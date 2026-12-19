<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select, { type SelectOption } from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { minutes } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import type { Chat, EffectivePermissions, KnownUser, PermissionSource } from "../../lib/types";
  import { capLabel, sortCapabilities } from "../labels";

  /**
   * What one person may do in one conversation: the capabilities the rules give them together, where each rule
   * comes from, the bounds of a limited moderator and the group's self-service switches. It only reads.
   */
  let { chat }: { chat: Chat | null } = $props();

  const RAW_ID = /^[^\s:]{1,128}$/;
  let userId = $state("");
  let busy = $state(false);
  let error = $state("");
  let result = $state<EffectivePermissions | null>(null);
  const requests = latest();
  $effect(() => () => requests.cancel());

  // People the bot has seen, those of this conversation first: a pick fills the id and checks at once.
  let known = $state<KnownUser[]>([]);
  void api<{ items: KnownUser[] }>("permissions?directory=users&limit=100").then((data) => { known = data.items; }).catch(() => {});
  const people = $derived.by((): Array<SelectOption<string>> => {
    if (!chat) return [];
    const here = chat.scopeKey;
    return known
      .filter((user) => user.platform === chat.platform && !user.isBot)
      .sort((a, b) => Number(b.lastSeenScope === here) - Number(a.lastSeenScope === here) || b.updatedAt - a.updatedAt)
      .map((user) => ({ value: user.userId, label: user.displayName || (user.username ? "@" + user.username : user.userId), hint: user.userId }));
  });

  const idError = $derived(userId.trim() !== "" && !RAW_ID.test(userId.trim()) ? t("rbac.invalidUser") : "");
  const canCheck = $derived(!!chat && !busy && userId.trim() !== "" && !idError);

  async function inspect() {
    if (!chat || !canCheck) return;
    const ticket = requests.begin();
    busy = true;
    error = "";
    try {
      const data = await api<EffectivePermissions>("chats/" + enc(chat.scopeKey) + "/effective-permissions?userId=" + enc(userId.trim()), "GET", undefined, ticket.signal);
      if (ticket.current()) result = data;
    } catch (err) {
      if (!ticket.current()) return;
      error = errorText(err);
      result = null;
    } finally {
      if (ticket.current()) busy = false;
    }
  }

  // Another conversation: what was shown belonged to the one before.
  $effect(() => {
    void chat?.scopeKey;
    requests.cancel();
    busy = false;
    result = null;
    error = "";
  });

  function sourceLabel(source: PermissionSource): string {
    return source.kind === "owner" ? t("eff.src.owner") : source.kind === "chat_admin" ? t("eff.src.admin") : source.kind === "acl" ? t("eff.src.acl") : t("eff.src.everyone");
  }
  /** A bound in seconds, in the largest even unit; an odd number of seconds as it is. */
  const span = (sec: number) => (sec % 60 === 0 ? minutes(sec / 60) : t("eff.seconds", { n: sec }));
  const sourceTone = (source: PermissionSource) => (source.kind === "owner" ? "ok" : source.kind === "everyone" ? "neutral" : "accent");
  const sourceScope = (source: PermissionSource) => (source.scopeKey === "global" ? t("eff.scope.global") : t("eff.scope.here"));
  /**
   * The bound of one moderation tool. A limited grant that leaves the tool out answers no bound either: that person
   * cannot use it at all, which is the opposite of "unlimited".
   */
  function boundText(view: EffectivePermissions, tool: string, bound: number | null, word: (value: number) => string): string {
    if (view.modLimited && !view.modTools.includes(tool)) return t("eff.notGranted");
    return bound === null ? t("eff.unbounded") : word(bound);
  }
</script>

{#if !chat}
  <div class="card"><Empty icon="shield" title={t("eff.pickChat")} hint={t("eff.pickChatHint")} /></div>
{:else}
  <div class="card">
    <form class="card-body form" onsubmit={(event) => { event.preventDefault(); void inspect(); }}>
      <div class="form-grid three">
        <Field label={t("eff.known")} group>
          <Select label={t("eff.known")} placeholder={t("eff.knownPick")} disabled={busy || people.length === 0}
            value={people.some((person) => person.value === userId.trim()) ? userId.trim() : undefined}
            onchange={(next) => { userId = next; void inspect(); }} options={people} />
        </Field>
        <Field label={t("rbac.userId")} error={idError}>
          <input class="input mono" bind:value={userId} autocomplete="off" spellcheck="false" readonly={busy} aria-invalid={Boolean(idError)} />
        </Field>
        <div class="field end"><button class="btn primary" type="submit" disabled={!canCheck}>{busy ? t("eff.checking") : t("eff.check")}</button></div>
      </div>
      <!-- Under the row, not under one field: the two inputs and the button keep one baseline. -->
      <p class="field-hint">{people.length ? t("eff.knownHint") : t("eff.knownNone")}</p>
    </form>
    {#if error}<div class="card-body eff-error"><Notice tone="danger">{error}</Notice></div>{/if}
    {#if result}
      {@const view = result}
      <dl class="kv eff-result" aria-label={t("eff.resultFor", { id: view.userId })}>
        <dt>{t("eff.who")}</dt>
        <dd>
          <IdText text={view.userId} />
          {#if view.isOwner}<Badge tone="ok">{t("eff.src.owner")}</Badge>{/if}
          {#if view.isAdmin}<Badge tone="accent">{t("eff.role.admin")}</Badge>{/if}
          {#if !view.isOwner && view.isAdmin === false}<Badge>{t("eff.role.member")}</Badge>{/if}
          {#if !view.verified}<Badge tone="warn" title={t("eff.unverifiedHint")}>{t("eff.unverified")}</Badge>{/if}
        </dd>
        <dt>{t("eff.caps")}</dt>
        <dd>
          {#each sortCapabilities(view.capabilities) as cap (cap)}<Badge tone="ok">{capLabel(cap)}</Badge>{:else}<span class="fg-2">{t("eff.capsNone")}</span>{/each}
        </dd>
        <dt>{t("eff.sources")}</dt>
        <dd class="eff-stack">
          {#each view.sourceSummary as source, index (index)}
            <div class="eff-source">
              <Badge tone={sourceTone(source)}>{sourceLabel(source)}</Badge>
              {#if source.kind === "owner"}
                <span class="fg-2">{t("eff.src.ownerNote")}</span>
              {:else}
                <span class="fg-2">{sourceScope(source)}</span>
                <span>{sortCapabilities(source.capabilities ?? []).map(capLabel).join(t("common.sep")) || "—"}</span>
                {#if source.limited}<Badge tone="warn">{t("rbac.limited")}</Badge>{/if}
              {/if}
            </div>
          {:else}
            <span class="fg-2">{t("eff.sourcesNone")}</span>
          {/each}
        </dd>
        {#if view.modTools.length || view.modLimited}
          <dt>{t("eff.mod")}</dt>
          <dd class="eff-stack">
            <div class="eff-source">
              <Badge tone={view.modLimited ? "warn" : "ok"}>{view.modLimited ? t("eff.mod.limited") : t("eff.mod.whole")}</Badge>
              {#each view.modTools as tool (tool)}<Badge mono>{tool}</Badge>{/each}
            </div>
            <div class="list-meta">
              <span>{t("eff.mod.mute", { limit: boundText(view, "mod_restrict", view.modBounds.maxMuteSec, span) })}</span>
              <span>{t("eff.mod.delete", { limit: boundText(view, "mod_delete_batch", view.modBounds.deleteWindowMin, minutes) })}</span>
            </div>
          </dd>
        {/if}
        {#if view.selfService.available}
          <dt>{t("eff.self")}</dt>
          <dd class="eff-source">
            <Badge tone={view.selfService.muteMaxSec > 0 ? "ok" : "neutral"}>{view.selfService.muteMaxSec > 0 ? t("eff.self.mute", { limit: span(view.selfService.muteMaxSec) }) : t("eff.self.muteOff")}</Badge>
            <Badge tone={view.selfService.kick ? "ok" : "neutral"}>{view.selfService.kick ? t("eff.self.kick") : t("eff.self.kickOff")}</Badge>
            <Badge tone={view.selfService.deleteMaxMin > 0 ? "ok" : "neutral"}>{view.selfService.deleteMaxMin > 0 ? t("eff.self.delete", { limit: minutes(view.selfService.deleteMaxMin) }) : t("eff.self.deleteOff")}</Badge>
            <Badge tone={view.selfService.remind ? "ok" : "neutral"}>{view.selfService.remind ? t("eff.self.remind") : t("eff.self.remindOff")}</Badge>
          </dd>
        {/if}
      </dl>
      <div class="card-footer"><span class="fg-2 grow">{t("eff.note")}</span></div>
    {:else if !error}
      <div class="card-body fg-2 eff-hint">{t("eff.hint")}</div>
    {/if}
  </div>
{/if}

<style>
  .eff-result { margin: 0; border-top: var(--hairline) solid var(--border); }
  .eff-stack { flex-direction: column; align-items: flex-start; gap: 8px; }
  .eff-source { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-width: 0; }
  .eff-error, .eff-hint { border-top: var(--hairline) solid var(--border); }
</style>
