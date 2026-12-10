<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import IdText from "../../components/IdText.svelte";
  import { t } from "../../lib/i18n.svelte";
  import type { ChatAccess, OnboardingGroup } from "../../lib/types";
  import GroupAccess from "./GroupAccess.svelte";
  import { chatName } from "./scopes";

  /** The groups the bot is in, each with its three-way choice; every choice is saved at once, so there is no Save button. */
  let { groups, onclose, onchange }: {
    groups: OnboardingGroup[];
    onclose: () => void;
    /** A choice was saved: the group now counts as decided. */
    onchange: (scopeKey: string, access: ChatAccess) => void;
  } = $props();
</script>

<Drawer title={t("dash.access.title")} subtitle={t("dash.access.sub")} {onclose}>
  <div class="form">
    {#if groups.length === 0}
      <div class="card"><Empty icon="users" title={t("dash.access.empty")} hint={t("dash.access.emptyHint")} /></div>
    {:else}
      <div class="card">
        <div class="list">
          {#each groups as group (group.scopeKey)}
            {@const name = chatName(group)}
            <div class="list-item">
              <div class="list-body">
                <span class="cell-title"><span class="break-anywhere">{name}</span>{#if !group.decided}<Badge tone="warn">{t("dash.access.pending")}</Badge>{/if}</span>
                <span class="list-meta"><IdText text={group.scopeKey} /></span>
                <GroupAccess scopeKey={group.scopeKey} access={group.access} decided={group.decided} {name} onsaved={(access) => onchange(group.scopeKey, access)} />
              </div>
            </div>
          {/each}
        </div>
      </div>
    {/if}
    <p class="fg-3">{t("dash.access.note")}</p>
  </div>
  {#snippet footer()}
    <button class="btn primary" type="button" onclick={onclose}>{t("common.done")}</button>
  {/snippet}
</Drawer>
