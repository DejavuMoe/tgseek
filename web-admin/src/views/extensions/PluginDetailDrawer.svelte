<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, errorText, pluginRuntimeApi } from "../../lib/api";
  import { chatKind, count, datetimeFull, list, percent, relative } from "../../lib/format";
  import { i18n, t } from "../../lib/i18n.svelte";
  import type { Chat, PluginCommandView, PluginRuntimeView, PluginScopeOverride, PluginView } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { capLabel, pluginEventLabel, pluginName, sortCapabilities } from "../labels";
  import { chatName } from "../agent/scopes";

  /**
   * What an installed plugin does at run time: where it is switched on (its default and the decisions per
   * conversation), what it adds (commands, skills, importers, a search provider, event handlers) and its model budget.
   * Every switch is saved at once; the drawer has no Save button.
   */
  let { plugin, onclose }: { plugin: PluginView; onclose: () => void } = $props();

  let runtime = $state<PluginRuntimeView | null>(null);
  let chats = $state<Chat[]>([]);
  let loadError = $state("");
  /** Scope keys (or `budget`, `add`) with a request on the way. */
  let busy = $state<Record<string, boolean>>({});
  let picked = $state("");
  /** The daily limit typed in; null (empty) keeps the default. */
  let budget = $state<number | null>(null);

  async function load() {
    loadError = "";
    try {
      const [view, listed] = await Promise.all([
        pluginRuntimeApi.runtime(plugin.id),
        api<{ chats: Chat[] }>("chats").catch(() => ({ chats: [] as Chat[] })),
      ]);
      apply(view.runtime);
      chats = listed.chats.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
    } catch (err) {
      loadError = errorText(err);
    }
  }
  void load();

  function apply(next: PluginRuntimeView) {
    runtime = next;
    budget = next.llm?.custom ? next.llm.limit : null;
  }

  const optIn = $derived(runtime?.conversations.optIn ?? false);
  const overrides = $derived([...(runtime?.conversations.overrides ?? [])].sort((a, b) => nameOf(a).localeCompare(nameOf(b))));
  const decided = $derived(new Set(overrides.map((row) => row.scopeKey)));
  /** Conversations the bot is in that have no decision yet. */
  const chatOptions = $derived(chats.filter((chat) => chat.isMember && !decided.has(chat.scopeKey))
    .map((chat) => ({ value: chat.scopeKey, label: chatName(chat), hint: chatKind(chat.chatType) + " · " + chat.scopeKey })));

  function nameOf(row: PluginScopeOverride): string {
    const chat = chats.find((item) => item.scopeKey === row.scopeKey);
    return chat ? chatName(chat) : row.title || row.scopeKey;
  }
  const byLabel = (who: string) => (who === "admin" ? t("prt.by.console") : t("prt.by.user", { id: who }));

  async function setScope(scopeKey: string, enabled: boolean | null, name: string) {
    if (busy[scopeKey]) return;
    busy[scopeKey] = true;
    try {
      apply((await pluginRuntimeApi.setScope(plugin.id, scopeKey, enabled)).runtime);
      toast(enabled === null ? t("prt.where.resetDone", { name }) : t(enabled ? "prt.where.onDone" : "prt.where.offDone", { name }));
      return true;
    } catch (err) {
      toast(errorText(err), "danger");
      return false;
    } finally {
      busy[scopeKey] = false;
    }
  }

  async function addChat() {
    const chat = chats.find((item) => item.scopeKey === picked);
    if (!chat || busy.add) return;
    busy.add = true;
    // A conversation is added with the opposite of the default: anything else would change nothing.
    if (await setScope(chat.scopeKey, optIn, chatName(chat))) picked = "";
    busy.add = false;
  }

  /** Who may run a command, in plain words. */
  function commandWho(command: PluginCommandView): string {
    if (command.ownerDmOnly) return t("prt.cmd.ownerDm");
    const caps = sortCapabilities(command.anyOf).map(capLabel);
    return caps.length ? t("prt.cmd.anyOf", { caps: list(caps, "or") }) : t("prt.cmd.everyone");
  }
  function commandWhere(command: PluginCommandView): string {
    const kinds = command.scopes.map((scope) => (scope === "dm" ? t("common.chatKindPrivate") : scope === "channel" ? t("common.chatKindChannel") : t("common.chatKindGroup")));
    return kinds.length ? t("prt.cmd.where", { where: list(kinds) }) : "";
  }
  const commandText = (command: PluginCommandView) => command.descriptions[i18n.lang] || command.description;

  const events = $derived(plugin.contributes?.events ?? []);
  const counters = $derived(runtime ? runtime.events.delivered + runtime.events.failed + runtime.events.timedOut + runtime.events.dropped : 0);
  const showEvents = $derived(events.length > 0 || counters > 0);
  const addsNothing = $derived(Boolean(runtime && !runtime.commands.length && !runtime.skills.length && !runtime.importers.length && !runtime.searchProvider && !showEvents));

  // ---- Model budget -------------------------------------------------------------------
  const budgetValue = $derived(typeof budget === "number" && Number.isFinite(budget) ? budget : null);
  const budgetError = $derived.by(() => {
    const llm = runtime?.llm;
    if (!llm || budgetValue === null) return "";
    return Number.isInteger(budgetValue) && budgetValue >= 0 && budgetValue <= llm.max ? "" : t("prt.llm.invalid", { max: count(llm.max) });
  });
  const budgetDirty = $derived(Boolean(runtime?.llm) && budgetValue !== null && budgetValue !== (runtime?.llm?.custom ? runtime.llm.limit : null));

  async function saveBudget(tokens: number | null) {
    if (busy.budget || budgetError) return;
    busy.budget = true;
    try {
      apply((await pluginRuntimeApi.setBudget(plugin.id, tokens)).runtime);
      toast(tokens === null ? t("prt.llm.resetDone") : t("prt.llm.saved"));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy.budget = false;
    }
  }
  function submitBudget(event: SubmitEvent) {
    event.preventDefault();
    if (budgetDirty && budgetValue !== null) void saveBudget(budgetValue);
  }
</script>

<Drawer title={t("prt.title", { name: pluginName(plugin) })} subtitle={runtime ? (runtime.running ? t("prt.subRunning") : t("prt.subStopped")) : ""} wide {onclose}>
  <div class="form prt">
    {#if loadError}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error: loadError })}</span>
          <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
        </div>
      </Notice>
    {:else if !runtime}
      <p class="fg-3" role="status">{t("common.loading")}</p>
    {:else}
      {#if !runtime.running}<Notice><span>{t("prt.notRunning")}</span></Notice>{/if}

      <section class="prt-section" aria-labelledby="prt-where">
        <h3 class="form-section-title" id="prt-where">{t("prt.where.title")}</h3>
        <p class="field-hint">{optIn ? t("prt.where.optIn") : t("prt.where.everywhere")}</p>
        <div class="card">
          {#if overrides.length}
            <div class="list">
              {#each overrides as row (row.scopeKey)}
                {@const name = nameOf(row)}
                <div class="list-item prt-row">
                  <div class="list-body">
                    <span class="cell-title">
                      <span class="break-anywhere">{name}</span>
                      {#if row.chatType}<Badge>{chatKind(row.chatType)}</Badge>{/if}
                      {#if !row.known}<Badge tone="warn">{t("prt.where.gone")}</Badge>{/if}
                    </span>
                    <span class="list-meta">
                      <IdText text={row.scopeKey} />
                      <span title={datetimeFull(row.updatedAt)}>{t(row.enabled ? "prt.where.onBy" : "prt.where.offBy", { who: byLabel(row.updatedBy), when: relative(row.updatedAt) })}</span>
                    </span>
                  </div>
                  <div class="row-actions">
                    <button class="btn ghost" type="button" disabled={busy[row.scopeKey]} onclick={() => setScope(row.scopeKey, null, name)} title={t("prt.where.resetTip")}>{t("prt.where.reset")}</button>
                    <Switch checked={row.enabled} disabled={busy[row.scopeKey] || (!row.known && !row.enabled)} label={t("prt.where.switchNamed", { name })}
                      onchange={(next) => setScope(row.scopeKey, next, name)} />
                  </div>
                </div>
              {/each}
            </div>
          {:else}
            <p class="card-body fg-3">{optIn ? t("prt.where.noneOptIn") : t("prt.where.noneEverywhere")}</p>
          {/if}
          <div class="card-footer prt-add">
            {#if chatOptions.length}
              <div class="prt-add-pick">
                <Select size="sm" label={t("prt.where.pick")} placeholder={t("prt.where.pick")} options={chatOptions} bind:value={picked} disabled={busy.add} />
              </div>
              <button class="btn sm" class:primary={optIn} type="button" disabled={!picked || busy.add} onclick={addChat}>
                <Icon name="plus" size={14} />{optIn ? t("prt.where.addOn") : t("prt.where.addOff")}
              </button>
            {:else}
              <span>{chats.length ? t("prt.where.allDecided") : t("prt.where.noChats")}</span>
            {/if}
          </div>
        </div>
      </section>

      <section class="prt-section" aria-labelledby="prt-adds">
        <h3 class="form-section-title" id="prt-adds">{t("prt.adds.title")}</h3>
        {#if addsNothing}
          <p class="field-hint">{t("prt.adds.nothing")}</p>
        {/if}
        {#if runtime.commands.length}
          <div class="card">
            <div class="card-band"><span>{t("prt.adds.commands", { n: runtime.commands.length })}</span></div>
            <div class="list">
              {#each runtime.commands as command (command.name)}
                <div class="list-item">
                  <div class="list-body">
                    <span class="cell-title"><span class="mono break-anywhere">/{command.name}</span>{#if command.usage}<span class="mono fg-3 break-anywhere">{command.usage}</span>{/if}</span>
                    {#if commandText(command)}<span class="break-anywhere">{commandText(command)}</span>{/if}
                    <span class="list-meta"><span>{commandWho(command)}</span>{#if commandWhere(command)}<span>{commandWhere(command)}</span>{/if}</span>
                  </div>
                </div>
              {/each}
            </div>
          </div>
        {/if}
        {#if runtime.skills.length}
          <div class="card">
            <div class="card-band"><span>{t("prt.adds.skills", { n: runtime.skills.length })}</span></div>
            <div class="list">
              {#each runtime.skills as skill (skill.id)}
                <div class="list-item">
                  <div class="list-body">
                    <span class="cell-title"><span class="break-anywhere">{skill.name}</span><Badge mono>{skill.id}</Badge></span>
                    {#if skill.description}<span class="break-anywhere">{skill.description}</span>{/if}
                    {#if skill.triggers.length}<span class="list-meta"><span>{t("prt.adds.triggers", { list: list(skill.triggers) })}</span></span>{/if}
                  </div>
                </div>
              {/each}
            </div>
          </div>
        {/if}
        {#if runtime.importers.length}
          <div class="card">
            <div class="card-band"><span>{t("prt.adds.importers", { n: runtime.importers.length })}</span></div>
            <div class="list">
              {#each runtime.importers as importer (importer.id)}
                <div class="list-item">
                  <div class="list-body">
                    <span class="cell-title"><span class="break-anywhere">{importer.name}</span><Badge mono>{importer.id}</Badge></span>
                    {#if importer.description}<span class="break-anywhere">{importer.description}</span>{/if}
                  </div>
                </div>
              {/each}
            </div>
            <div class="card-footer"><a class="btn sm" href="#/agent/memory">{t("prt.adds.importersLink")}<Icon name="arrow-right" size={13} /></a></div>
          </div>
        {/if}
        {#if runtime.searchProvider}
          <div class="card">
            <div class="list-item">
              <div class="list-body">
                <span class="cell-title"><Icon name="search" size={14} /><span class="break-anywhere">{t("prt.adds.search", { name: runtime.searchProvider })}</span></span>
                <span class="list-meta"><span>{t("prt.adds.searchHint")}</span></span>
              </div>
              <div class="row-actions"><a class="btn sm" href="#/system/search">{t("prt.adds.searchLink")}</a></div>
            </div>
          </div>
        {/if}
        {#if showEvents}
          <div class="card">
            <div class="card-band"><span>{events.length ? t("prt.events.reads", { list: list(events.map(pluginEventLabel)) }) : t("prt.events.title")}</span></div>
            <dl class="kv prt-events">
              <dt>{t("prt.events.delivered")}</dt><dd class="tnum">{count(runtime.events.delivered)}</dd>
              <dt>{t("prt.events.failed")}</dt><dd class="tnum" class:danger-fg={runtime.events.failed > 0}>{count(runtime.events.failed)}</dd>
              <dt>{t("prt.events.timedOut")}</dt><dd class="tnum" class:warn-fg={runtime.events.timedOut > 0}>{count(runtime.events.timedOut)}</dd>
              <dt>{t("prt.events.dropped")}</dt><dd class="tnum" class:warn-fg={runtime.events.dropped > 0}>{count(runtime.events.dropped)}</dd>
            </dl>
            <div class="card-footer"><span>{t("prt.events.hint")}</span></div>
          </div>
        {/if}
      </section>

      {#if runtime.llm}
        {@const llm = runtime.llm}
        <section class="prt-section" aria-labelledby="prt-llm">
          <h3 class="form-section-title" id="prt-llm">{t("prt.llm.title")}</h3>
          <p class="field-hint">{t("prt.llm.desc")}</p>
          <form class="card card-body form" onsubmit={submitBudget} novalidate>
            <div class="prt-usage">
              <span class="tnum">{t("prt.llm.used", { used: count(llm.used), limit: count(llm.limit) })}</span>
              {#if llm.limit > 0}<progress class="share-bar" max="100" value={Math.min(100, (llm.used / llm.limit) * 100)}>{percent(llm.used, llm.limit)}</progress>{/if}
              <Badge tone={llm.custom ? "accent" : "neutral"}>{llm.custom ? t("prt.llm.custom") : t("prt.llm.default", { n: count(llm.defaultLimit) })}</Badge>
              {#if llm.remaining <= 0}<Badge tone="warn">{t("prt.llm.spent")}</Badge>{/if}
            </div>
            <Field label={t("prt.llm.limit")} hint={t("prt.llm.limitHint", { n: count(llm.defaultLimit) })} error={budgetError} group>
              <div class="prt-budget">
                <input class="input tnum" type="number" min="0" max={llm.max} step="1000" inputmode="numeric" aria-label={t("prt.llm.limit")}
                  placeholder={String(llm.defaultLimit)} bind:value={budget} readonly={busy.budget} aria-invalid={Boolean(budgetError)} />
                <button class="btn primary" type="submit" disabled={busy.budget || !budgetDirty || Boolean(budgetError)}>{t("common.save")}</button>
                {#if llm.custom}<button class="btn" type="button" disabled={busy.budget} onclick={() => saveBudget(null)}>{t("prt.llm.useDefault")}</button>{/if}
              </div>
            </Field>
          </form>
        </section>
      {/if}
    {/if}
  </div>
  {#snippet footer()}
    <button class="btn primary" type="button" onclick={onclose}>{t("common.done")}</button>
  {/snippet}
</Drawer>

<style>
  .prt-section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-width: 0; }
  .prt-section > .card { margin: 0; }
  .prt-row { align-items: center; }
  .prt-add { gap: 8px; }
  .prt-add > span { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
  .prt-add-pick { flex: 1 1 220px; min-width: 0; }
  .prt-usage { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
  .prt-budget { display: flex; flex-wrap: wrap; gap: 8px; }
  .prt-budget > .input { flex: 1 1 160px; min-width: 0; }
  .prt-budget > .btn { flex-shrink: 0; }
  .prt-events { grid-template-columns: minmax(0, 1fr) auto; }
  @media (max-width: 560px) {
    .prt-row { flex-wrap: wrap; }
  }
</style>
