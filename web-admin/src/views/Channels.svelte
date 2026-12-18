<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import HoldButton from "../components/HoldButton.svelte";
  import Notice from "../components/Notice.svelte";
  import OwnerPanel from "../components/OwnerPanel.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Section from "../components/Section.svelte";
  import { tick, untrack } from "svelte";
  import { api, enc, errorText, peek } from "../lib/api";
  import { dataOf, errorOf, fail, idle, loading, settle, type AsyncState } from "../lib/async-state";
  import { datetimeFull, relative } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import { createPoller } from "../lib/poller";
  import { latest } from "../lib/request-guard";
  import type { ChannelInstance, DriverInfo, OwnerIdentity, Secret } from "../lib/types";
  import { navigateSafely, route, toast } from "../lib/ui.svelte";
  import QrPanel from "./channels/QrPanel.svelte";
  import ChannelDrawer from "./channels/ChannelDrawer.svelte";
  import { reportStart } from "./channels/report";
  import { CHANNEL_TONE, channelError, channelStateLabel, pluginDesc, proxyModeLabel } from "./labels";

  let channels = $state<ChannelInstance[]>([]);
  let drivers = $state<DriverInfo[]>([]);
  let owners = $state<OwnerIdentity[]>([]);
  /**
   * The vault list as one state (SM-21): a failed poll keeps the last good list, so an open drawer never drops
   * to "no vault configured" because of a transient error.
   */
  type SecretsPayload = { configured: boolean; secrets: Secret[] };
  let secretsState = $state<AsyncState<SecretsPayload>>(idle);
  const secrets = $derived(dataOf(secretsState)?.secrets ?? []);
  const vaultConfigured = $derived(dataOf(secretsState)?.configured ?? false);
  /** Set only while there is no list to show at all (the first read failed): the drawer says so instead of claiming there is no vault. */
  const secretsError = $derived(dataOf(secretsState) === null ? errorOf(secretsState) : "");
  /** Set by the first successful load: until then a failure shows an error with a retry, not empty lists. */
  let loaded = $state(false);
  let error = $state("");
  let refreshing = $state(false);
  let now = $state(Date.now());
  /** The lifecycle call on its way per instance (SM-21): starting one instance never unlocks another that is still moving. */
  type Op = "starting" | "stopping" | "restarting";
  let ops = $state<Record<string, Op>>({});
  /** The open drawer; `instance` is the snapshot its form starts from (live state comes from `channels`). */
  let drawer = $state<{ instance: ChannelInstance | null; platform: string } | null>(null);
  /** Refreshes overlap (two polls, actions, the button): only the answer to the newest request is applied. */
  const guard = latest();

  // Stale-while-revalidate: the last answers show at once (a revisit, a prefetch), the first refresh replaces them.
  {
    const c = peek<{ channels: ChannelInstance[]; drivers: DriverInfo[]; owners: OwnerIdentity[] }>("channels");
    const s = peek<SecretsPayload>("secrets");
    if (c) {
      channels = c.data.channels; drivers = c.data.drivers; owners = c.data.owners;
      if (s) secretsState = settle(idle, 0, s.data, s.at);
      loaded = true;
    }
  }

  async function load() {
    const ticket = guard.begin();
    refreshing = true;
    secretsState = loading(secretsState, ticket.gen);
    try {
      const [c, s] = await Promise.allSettled([
        api<{ channels: ChannelInstance[]; drivers: DriverInfo[]; owners: OwnerIdentity[] }>("channels", "GET", undefined, ticket.signal),
        api<SecretsPayload>("secrets", "GET", undefined, ticket.signal),
      ]);
      if (!ticket.current()) return;
      secretsState = s.status === "fulfilled" ? settle(secretsState, ticket.gen, s.value, Date.now()) : fail(secretsState, ticket.gen, errorText(s.reason));
      if (c.status === "rejected") {
        error = errorText(c.reason);
        return;
      }
      channels = c.value.channels; drivers = c.value.drivers; owners = c.value.owners;
      error = "";
      loaded = true;
      now = Date.now();
    } finally {
      if (ticket.current()) refreshing = false;
    }
  }

  // One poller: every 10 s while the page is visible, every 2.5 s while an instance waits for its QR code to be
  // scanned. Runs never overlap, a refresh asked for during a run is not dropped, and every answer goes through `guard`.
  const awaitingQr = $derived(channels.some((channel) => channel.state === "awaiting_qr"));
  const poller = createPoller({
    every: 10_000, fastEvery: 2_500, fast: () => awaitingQr,
    visible: () => !document.hidden,
    onVisibility: (listener) => {
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
    run: () => load(),
  });
  /** The button, the retry and what follows an action: a run now, or right after the one on the way. */
  const refresh = () => poller.poke({ force: true });
  $effect(() => {
    untrack(() => poller.start());
    return () => { poller.stop(); guard.cancel(); };
  });

  // `#/channels/owners` (the dashboard's "pair an owner" step) scrolls to the owner panel once it is shown.
  $effect(() => {
    if (!loaded || route.sub !== "owners") return;
    void tick().then(() => document.getElementById("owners")?.scrollIntoView({ block: "start" }));
  });

  /** Drivers first, in plugin order; instances whose driver is gone come last. */
  const groups = $derived(drivers.map((driver) => ({ driver, items: channels.filter((channel) => channel.platform === driver.platform) })));
  const orphans = $derived(channels.filter((channel) => !drivers.some((driver) => driver.platform === channel.platform)));

  const caps = (driver: DriverInfo): string[] => {
    const c = driver.capabilities;
    return [
      c.supportsThreads && t("chan.cap.threads"), c.supportsEdit && t("chan.cap.edit"), c.supportsDelete && t("chan.cap.delete"),
      c.supportsFiles && t("chan.cap.files"), c.supportsTyping && t("chan.cap.typing"), c.supportsButtons && t("chan.cap.buttons"),
      c.supportsModeration && t("chan.cap.moderation"),
    ].filter((item): item is string => Boolean(item));
  };

  const OP: Record<"start" | "stop" | "restart", Op> = { start: "starting", stop: "stopping", restart: "restarting" };

  async function lifecycle(channel: ChannelInstance, action: "start" | "stop" | "restart") {
    if (ops[channel.id]) return;
    ops[channel.id] = OP[action];
    try {
      const { channel: after } = await api<{ channel: ChannelInstance }>("channels/" + enc(channel.id) + "/" + action, "POST");
      if (action === "stop") toast(t("chan.stoppedToast", { name: channel.name }));
      else reportStart(after, t(action === "start" ? "chan.started" : "chan.restarted", { name: channel.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      const rest = { ...ops };
      delete rest[channel.id];
      ops = rest;
      await refresh();
    }
  }

  const remove = (channel: ChannelInstance) => api("channels/" + enc(channel.id), "DELETE");

  const open = (instance: ChannelInstance | null, platform: string) => {
    drawer = { instance: instance ? $state.snapshot(instance) : null, platform };
  };
</script>

<PageHeader title={t("chan.title")}>
  {#snippet actions()}
    <button class="btn icon" type="button" onclick={refresh} disabled={refreshing} title={t("chan.refresh")} aria-label={t("chan.refresh")}>
      <span class:spin={refreshing}><Icon name="refresh" size={16} /></span>
    </button>
    <button class="btn primary" type="button" disabled={drivers.length === 0} title={drivers.length === 0 ? t("chan.noDrivers.title") : undefined}
      onclick={() => open(null, drivers[0]?.platform ?? "")}><Icon name="plus" size={16} />{t("chan.new")}</button>
  {/snippet}
</PageHeader>

{#snippet retry(tone: "warn" | "danger")}
  <Notice {tone}>
    <div class="notice-row">
      <span class="grow">{t("common.loadFailedWith", { error })}</span>
      <button class="btn sm" type="button" onclick={refresh} disabled={refreshing}>{t("common.retry")}</button>
    </div>
  </Notice>
{/snippet}

{#if error && !loaded}
  {@render retry("danger")}
{:else if !loaded}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else}
  {#if error}{@render retry("warn")}{/if}

  {#if drivers.length === 0 && channels.length === 0}
    <div class="card">
      <Empty icon="hub" title={t("chan.noDrivers.title")} hint={t("chan.noDrivers.body")}>
        {#snippet action()}<button class="btn" type="button" onclick={() => navigateSafely("extensions", "marketplace")}>{t("chan.noDrivers.cta")}<Icon name="arrow-right" size={14} /></button>{/snippet}
      </Empty>
    </div>
  {/if}

  {#each groups as group (group.driver.platform)}
    {@const capList = caps(group.driver)}
    <Section title={group.driver.name} description={pluginDesc(group.driver)}>
      {#snippet actions()}
        <Badge mono outline>{group.driver.platform}</Badge>
        <button class="btn sm" type="button" onclick={() => open(null, group.driver.platform)}><Icon name="plus" size={14} />{t("chan.group.add")}</button>
      {/snippet}
      <!-- The plugin group is a heading with a line of facts, not a frame: each instance below is its own card. -->
      <div class="channel-group-meta">
        <span class="fg-2 break-anywhere">{t("chan.group.plugin", { plugin: group.driver.pluginId })}</span>
        {#if capList.length}
          <span class="chips" role="group" aria-label={t("chan.group.caps")}><span class="fg-2">{t("chan.group.caps")}</span>{#each capList as cap (cap)}<Badge outline>{cap}</Badge>{/each}</span>
        {/if}
      </div>
      {#if group.items.length === 0}
        <div class="card">
          <Empty icon="hub" title={t("chan.group.empty")} hint={t("chan.group.emptyHint")}>
            {#snippet action()}<button class="btn sm" type="button" onclick={() => open(null, group.driver.platform)}><Icon name="plus" size={14} />{t("chan.group.add")}</button>{/snippet}
          </Empty>
        </div>
      {:else}
        {#each group.items as channel (channel.id)}
          <div class="card">{@render instanceRow(channel)}</div>
        {/each}
      {/if}
    </Section>
  {/each}

  {#if orphans.length}
    <Section title={t("chan.orphan.title")} description={t("chan.orphan.desc")}>
      {#each orphans as channel (channel.id)}<div class="card">{@render instanceRow(channel)}</div>{/each}
    </Section>
  {/if}

  <div id="owners" class="anchor-target"><OwnerPanel {owners} {channels} onchange={refresh} /></div>
{/if}

{#snippet instanceRow(channel: ChannelInstance)}
  {@const failure = channelError(channel)}
  {@const busy = Boolean(ops[channel.id])}
  <div class="list-item">
    <div class="list-body">
      <span class="cell-title">
        <span class="dot {CHANNEL_TONE[channel.state]}"></span>
        <span class="break-anywhere">{channel.name}</span>
        <Badge tone={CHANNEL_TONE[channel.state] === "off" ? "neutral" : CHANNEL_TONE[channel.state]}>{channelStateLabel(channel.state)}</Badge>
      </span>
      <span class="list-meta">
        <span class="mono break-anywhere">{channel.id}</span>
        <span>{t("chan.row.proxy", { mode: proxyModeLabel(channel.proxyMode) })}</span>
        {#if channel.health?.lastInboundAt}
          <span title={datetimeFull(channel.health.lastInboundAt)}>{t("chan.row.lastMsg", { when: relative(channel.health.lastInboundAt, now) })}</span>
        {:else}
          <span>{t("chan.row.noMsg")}</span>
        {/if}
      </span>
      {#if failure}<span class="cell-error clamp-3" title={failure}>{failure}</span>{/if}
      <QrPanel {channel} />
    </div>
    <!-- An enabled instance can always be stopped, also while it fails or waits for a QR scan; restarting it retries. -->
    <div class="row-actions">
      {#if channel.enabled}
        <button class="btn ghost sm" type="button" disabled={busy || !channel.driverAvailable} onclick={() => lifecycle(channel, "restart")}>{t("common.restart")}</button>
        <button class="btn ghost sm" type="button" disabled={busy} onclick={() => lifecycle(channel, "stop")}>{t("common.stop")}</button>
      {:else}
        <button class="btn ghost sm" type="button" disabled={busy || !channel.driverAvailable} onclick={() => lifecycle(channel, "start")}>{t("common.start")}</button>
      {/if}
      <button class="btn ghost sm" type="button" aria-label={t("common.editNamed", { name: channel.name })} onclick={() => open(channel, channel.platform)}>{t("common.edit")}</button>
      <HoldButton class="btn ghost sm danger" label={t("common.delete")} name={t("common.deleteNamed", { name: channel.name })} hint={t("chan.deleteBody")} disabled={busy}
        action={() => remove(channel)} ondone={() => void refresh()} />
    </div>
  </div>
{/snippet}

{#if drawer}
  <ChannelDrawer instance={drawer.instance} {channels} platform={drawer.platform} {drivers} {secrets} {vaultConfigured} {secretsError} onretrysecrets={refresh}
    onclose={() => (drawer = null)} onsaved={refresh} />
{/if}
