<script lang="ts">
  import { t } from "../../lib/i18n.svelte";
  import type { Chat } from "../../lib/types";
  import { skillScopeLabel } from "../labels";
  import Checkbox from "../../components/Checkbox.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Select from "../../components/Select.svelte";
  import { chatName, isChatScopeKey, skillScopeName } from "./scopes";

  /**
   * Where a skill is on: `global`, a scope type, or full scope keys of known chats. This setting is sent
   * with every save and replaces any `scopes` line in the SKILL.md frontmatter.
   */
  let { scopes = $bindable(["global"]), chats, disabled = false }: { scopes?: string[]; chats: Chat[]; disabled?: boolean } = $props();

  const TYPES = ["global", "chat", "channel", "dm"];
  /** The service accepts at most this many entries. */
  const MAX_SCOPES = 32;
  let custom = $state("");
  /** Known chats not picked yet, offered in the custom Select. */
  const chatOptions = $derived(chats.filter((chat) => !scopes.includes(chat.scopeKey)).map((chat) => ({ value: chat.scopeKey, label: chatName(chat), hint: chat.scopeKey })));
  const extra = $derived(scopes.filter((scope) => !TYPES.includes(scope)));
  const customError = $derived(custom.trim() && !TYPES.includes(custom.trim()) && !isChatScopeKey(custom.trim()) ? t("skills.f.customScopeInvalid") : "");
  const full = $derived(scopes.length >= MAX_SCOPES);
  const error = $derived(customError || (scopes.length === 0 ? t("skills.f.scopesEmpty") : ""));
  /** With "global" on, every other entry is already covered. */
  const hint = $derived(scopes.includes("global") && scopes.length > 1 ? t("skills.f.globalCovers") : t("skills.f.scopesHint"));

  function toggle(scope: string, on: boolean) {
    scopes = on ? [...new Set([...scopes, scope])] : scopes.filter((item) => item !== scope);
  }
  function addCustom() {
    const value = custom.trim();
    if (!value || customError || full) return;
    toggle(value, true);
    custom = "";
  }
</script>

<Field label={t("skills.f.scopes")} {hint} {error} group>
  <div class="check-list">
    {#each TYPES as scope (scope)}
      <Checkbox checked={scopes.includes(scope)} {disabled} onchange={(on) => toggle(scope, on)} label={skillScopeLabel(scope)} meta={scope} metaMono />
    {/each}
    {#each extra as scope (scope)}
      <Checkbox checked {disabled} onchange={(on) => toggle(scope, on)} label={skillScopeName(scope, chats)} meta={scope} metaMono />
    {/each}
  </div>
  <div class="row wrap">
    <input class="input mono grow" bind:value={custom} placeholder={t("skills.f.customScopePh")} aria-label={t("skills.f.customScope")}
      aria-invalid={customError ? "true" : undefined} readonly={disabled}
      onkeydown={(event) => { if (event.key === "Enter") { event.preventDefault(); addCustom(); } }} />
    {#if chatOptions.length}<div class="scope-select"><Select size="sm" label={t("skills.f.pickChat")} value="" disabled={disabled || full} placeholder={t("skills.f.pickChat")} options={chatOptions} onchange={(v) => { if (v) toggle(v, true); }} /></div>{/if}
    <button class="btn" type="button" onclick={addCustom} disabled={disabled || full || !custom.trim() || !!customError}><Icon name="plus" size={14} />{t("skills.f.addScope")}</button>
  </div>
</Field>
