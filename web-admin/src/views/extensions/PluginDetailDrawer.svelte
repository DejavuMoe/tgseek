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
  import { dataOf, errorOf, fail, idle, loading, settle, type AsyncState } from "../../lib/async-state";
  import { chatKind, codeList, count, datetimeFull, joinList, list, percent, relative } from "../../lib/format";
  import { i18n, t } from "../../lib/i18n.svelte";
  import type { Chat, PluginCommandView, PluginRuntimeView, PluginScopeOverride, PluginView } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { capLabel, pluginEventLabel, pluginName, sortCapabilities } from "../labels";
  import { chatName } from "../agent/scopes";
  import { PERMISSION_DOMAINS, permissionMeta } from "./meta";

  /**
   * What an installed plugin does at run time, in three groups: what it may do (its permissions), where it is
   * switched on (its default and the decisions per conversation) and what it uses (its model budget). What it adds
   * (commands, skills, importers, a search provider, event handlers) is kept behind one disclosure.
   * Every switch is saved at once; the drawer has no Save button.
   * `update` is the newer version an enabled marketplace source offers, read from the cached index by the list.
   */
  let { plugin, update = null, onclose }: {
    plugin: PluginView; update?: { version: string; sourceName: string } | null; onclose: () => void;
  } = $props();

  /** Every answer carries the next number: an older one never replaces a newer (a reload over a switch just saved). */
  let counter = 0;
  let runtimeState = $state<AsyncState<PluginRuntimeView>>(idle);
  let chats = $state<Chat[]>([]);
  /** Scope keys (or `budget`, `add`) with a request on the way. */
  let busy = $state<Record<string, boolean>>({});
  let picked = $state("");
  /** The daily limit typed in; null (empty) keeps the default. */
  let budget = $state<number | null>(null);
  /** The things the plugin adds are folded away until asked for. */
  let more = $state(false);

  const runtime = $derived(dataOf(runtimeState));
  const loadError = $derived(errorOf(runtimeState));

  /**
   * v0.6.37: the conversation list has its own counter. A switch applied while a reload is on its way bumps the
   * runtime's counter and drops that reload's runtime, but never the list of conversations it brought.
   */
  let chatsCounter = 0;

  async function load() {
    const mine = ++counter;
    const mineChats = ++chatsCounter;
    runtimeState = loading(runtimeState, mine);
    try {
      const [view, listed] = await Promise.all([
        pluginRuntimeApi.runtime(plugin.id),
        api<{ chats: Chat[] }>("chats").catch(() => null),
      ]);
      // A failed list keeps the one on screen.
      if (listed && mineChats === chatsCounter) chats = listed.chats.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
      if (mine !== counter) return;
      apply(view.runtime, mine);
    } catch (err) {
      // The runtime on screen stays; a first failure leaves nothing, so the drawer shows the error and a retry.
      runtimeState = fail(runtimeState, mine, errorText(err));
    }
  }
  void load();

  function apply(next: PluginRuntimeView, gen = ++counter) {
    runtimeState = settle(runtimeState, gen, next, Date.now());
    budget = next.llm?.custom ? next.llm.limit : null;
  }

  const optIn = $derived(runtime?.conversations.optIn ?? false);
  const overrides = $derived([...(runtime?.conversations.overrides ?? [])].sort((a, b) => nameOf(a).localeCompare(nameOf(b))));
  const decided = $derived(new Set(overrides.map((row) => row.scopeKey)));
  /** Conversations the bot is in that have no decision yet. */
  const chatOptions = $derived(chats.filter((chat) => chat.isMember && !decided.has(chat.scopeKey))
    .map((chat) => ({ value: chat.scopeKey, label: chatName(chat), hint: joinList([chatKind(chat.chatType), chat.scopeKey]) })));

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

  /** The permissions the plugin was approved with, by domain; a domain with none is left out. */
  const permissions = $derived(PERMISSION_DOMAINS
    .map((domain) => ({ domain, meta: permissionMeta(domain), entries: plugin.permissions?.[domain] ?? [] }))
    .filter((row) => row.entries.length));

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
  /**
   * A channel driver that adds nothing a conversation could switch (no tool, command, skill, importer, search provider
   * or event handler of its own) works only inside its own channel instances: the conversation switches would change
   * nothing, so they are left out. A decision someone already made keeps the section, or it could not be taken back.
   */
  const channelOnly = $derived.by(() => {
    if (!runtime || plugin.category !== "channel" || optIn || overrides.length) return false;
    const c = plugin.contributes;
    const declared = (c?.tools.length ?? 0) + (c?.playbooks.length ?? 0) + (c?.commands?.length ?? 0) + (c?.events?.length ?? 0)
      + (c?.skills?.length ?? 0) + (c?.providers?.length ?? 0);
    const live = runtime.commands.length + runtime.skills.length + runtime.importers.length + (runtime.subscribed?.length ?? 0) + (runtime.searchProvider ? 1 : 0);
    return declared + live === 0;
  });

  /** What the running plugin adds, as counts: the lists themselves are under "more". */
  const contributions = $derived.by(() => {
    const c = plugin.contributes;
    const tools = (c?.tools.length ?? 0) + (runtime?.dynamicTools?.length ?? plugin.dynamicTools?.length ?? 0);
    const commands = runtime?.commands.length ?? c?.commands?.length ?? 0;
    const skills = runtime?.skills.length ?? c?.skills?.length ?? 0;
    const providers = (runtime ? runtime.importers.length + (runtime.searchProvider ? 1 : 0) : c?.providers?.length ?? 0);
    return [
      c?.channels.length ? t("prt.run.channels", { n: c.channels.length }) : "",
      tools ? t("prt.run.tools", { n: tools }) : "",
      commands ? t("prt.run.commands", { n: commands }) : "",
      skills ? t("prt.run.skills", { n: skills }) : "",
      c?.playbooks.length ? t("prt.run.playbooks", { n: c.playbooks.length }) : "",
      providers ? t("prt.run.providers", { n: providers }) : "",
      c?.intervals ? t("prt.run.intervals", { n: c.intervals }) : "",
      c?.events?.length ? t("prt.run.events", { n: c.events.length }) : "",
    ].filter(Boolean);
  });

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
    {#if plugin.version || update}
      <div class="chips prt-version">
        {#if plugin.version}<Badge mono outline>{t("prt.version", { version: plugin.version })}</Badge>{/if}
        {#if update}<Badge tone="accent" dot title={t("prt.updateHint", { source: update.sourceName })}>{t("prt.update", { version: update.version })}</Badge>{/if}
      </div>
    {/if}
    {#if loadError}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error: loadError })}</span>
          <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
        </div>
      </Notice>
    {/if}
    {#if runtime}
      {#if !runtime.running}<Notice><span>{t("prt.notRunning")}</span></Notice>{/if}

      {#if plugin.active}
        <section class="prt-section" aria-labelledby="prt-run">
          <h3 class="form-section-title" id="prt-run">{t("prt.run.title")}</h3>
          <div class="card">
            <dl class="kv">
              <dt title={t("prt.run.generationHint")}>{t("prt.run.generation")}</dt>
              <dd class="tnum">{count(plugin.generation ?? 0)}</dd>
              <dt>{t("prt.run.mounted")}</dt>
              <dd class="tnum">{#if plugin.lastMountedAt}<span title={datetimeFull(plugin.lastMountedAt)}>{relative(plugin.lastMountedAt)}</span>{:else}<span class="fg-2">{t("prt.run.mountedUnknown")}</span>{/if}</dd>
              <dt>{t("prt.run.adds")}</dt>
              <dd>{#if contributions.length}{list(contributions)}{:else}<span class="fg-2">{t("prt.run.addsNone")}</span>{/if}</dd>
            </dl>
          </div>
        </section>
      {/if}

      <section class="prt-section" aria-labelledby="prt-may">
        <h3 class="form-section-title" id="prt-may">{t("prt.may.title")}</h3>
        {#if permissions.length}
          <div class="card">
            <dl class="kv">
              {#each permissions as row (row.domain)}
                <dt title={row.meta.hint}><Icon name={row.meta.icon} size={14} />{row.meta.label}</dt>
                <dd class="chips">{#each row.entries as entry (entry)}<Badge outline mono>{entry}</Badge>{/each}</dd>
              {/each}
            </dl>
          </div>
        {:else}
          <p class="field-hint">{t("prt.may.none")}</p>
        {/if}
      </section>

      {#if channelOnly}
        <p class="field-hint prt-channel-only">{t("prt.where.channelOnly")}</p>
      {:else}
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
                      <span class="tnum" title={datetimeFull(row.updatedAt)}>{t(row.enabled ? "prt.where.onBy" : "prt.where.offBy", { who: byLabel(row.updatedBy), when: relative(row.updatedAt) })}</span>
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
            <p class="card-body fg-2">{optIn ? t("prt.where.noneOptIn") : t("prt.where.noneEverywhere")}</p>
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
      {/if}

      {#if runtime.llm}
        {@const llm = runtime.llm}
        <section class="prt-section" aria-labelledby="prt-llm">
          <h3 class="form-section-title" id="prt-llm">{t("prt.llm.title")}</h3>
          <p class="field-hint">{t("prt.llm.desc")}</p>
          <form class="card card-body form" onsubmit={submitBudget} novalidate>
            <div class="prt-usage">
              <span class="tnum">{t("prt.llm.used", { used: count(llm.used), limit: count(llm.limit) })}</span>
              {#if llm.limit > 0}<progress class="share-bar" max="100" value={Math.min(100, (llm.used / llm.limit) * 100)}>{percent(llm.used, llm.limit)}</progress>{/if}
              <Badge tone={llm.custom ? "accent" : "neutral"}><span class="tnum">{llm.custom ? t("prt.llm.custom") : t("prt.llm.default", { n: count(llm.defaultLimit) })}</span></Badge>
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

      {#if !addsNothing}
        <section class="prt-section" aria-labelledby="prt-adds">
          <h3 class="form-section-title prt-adds-title" id="prt-adds">
            <button class="prt-more" type="button" aria-expanded={more} aria-controls="prt-adds-body" onclick={() => (more = !more)}>
              <span class="term-chev" class:flip={more}><Icon name="chevron-down" size={14} /></span>{t("prt.more")}
            </button>
          </h3>
          {#if more}
            <div class="prt-section" id="prt-adds-body">
              <h4 class="prt-subtitle">{t("prt.adds.title")}</h4>
              {#if runtime.commands.length}
                <div class="card">
                  <div class="card-band"><span>{t("prt.adds.commands", { n: runtime.commands.length })}</span></div>
                  <div class="list">
                    {#each runtime.commands as command (command.name)}
                      <div class="list-item">
                        <div class="list-body">
                          <span class="cell-title"><span class="mono break-anywhere">/{command.name}</span>{#if command.usage}<span class="mono fg-2 break-anywhere">{command.usage}</span>{/if}</span>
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
                          {#if skill.triggers.length}<span class="list-meta"><span>{t("prt.adds.triggers", { list: codeList(skill.triggers) })}</span></span>{/if}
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
                  <div class="card-footer"><a class="btn sm" href="#/agent/memory">{t("prt.adds.importersLink")}<Icon name="arrow-right" size={14} /></a></div>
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
            </div>
          {/if}
        </section>
      {/if}
    {:else if !loadError}
      <p class="fg-2" role="status">{t("common.loading")}</p>
    {/if}
  </div>
  {#snippet footer()}
    <button class="btn primary" type="button" onclick={onclose}>{t("common.done")}</button>
  {/snippet}
</Drawer>

<style>
  .prt-section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-width: 0; }
  .prt-section > .card { margin: 0; }
  .prt-version { margin-top: 0; }
  .prt-channel-only { margin: 0; }
  .prt-row { align-items: center; }
  .prt-add { gap: 8px; }
  .prt-add > span { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
  .prt-add-pick { flex: 1 1 220px; min-width: 0; }
  .prt-usage { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
  .prt-budget { display: flex; flex-wrap: wrap; gap: 8px; }
  .prt-budget > .input { flex: 1 1 160px; min-width: 0; }
  .prt-budget > .btn { flex-shrink: 0; }
  .prt-events { grid-template-columns: minmax(0, 1fr) auto; }
  /* The disclosure is the section's heading: one row, the whole row opens it. */
  .prt-adds-title { margin: 0; }
  .prt-more {
    display: flex; align-items: center; gap: 6px; width: 100%; min-height: var(--h); padding: 0 8px; border: 0; border-radius: var(--r-sm);
    background: transparent; color: var(--fg); font: inherit; text-align: left; cursor: pointer;
  }
  .prt-more:hover { background: var(--fill-1); }
  .prt-subtitle { margin: 0; font-size: var(--text); font-weight: 600; color: var(--fg); }
  .prt-section :global(.kv > dt) { gap: 8px; align-items: center; }
  @media (max-width: 560px) {
    .prt-row { flex-wrap: wrap; }
  }
</style>
