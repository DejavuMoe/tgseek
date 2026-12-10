<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import OwnerPanel from "../components/OwnerPanel.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Section from "../components/Section.svelte";
  import { tick, untrack } from "svelte";
  import { api, enc, errorText, peek } from "../lib/api";
  import { datetimeFull, relative } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import type { ChannelInstance, DriverInfo, OwnerIdentity, Secret } from "../lib/types";
  import { confirmAction, navigateSafely, route, toast } from "../lib/ui.svelte";
  import QrPanel from "./channels/QrPanel.svelte";
  import ChannelDrawer from "./channels/ChannelDrawer.svelte";
  import { reportStart } from "./channels/report";
  import { CHANNEL_TONE, channelError, channelStateLabel, proxyModeLabel } from "./labels";

  let channels = $state<ChannelInstance[]>([]);
  let drivers = $state<DriverInfo[]>([]);
  let owners = $state<OwnerIdentity[]>([]);
  let secrets = $state<Secret[]>([]);
  let vaultConfigured = $state(false);
  /** Set by the first successful load: until then a failure shows an error with a retry, not empty lists. */
  let loaded = $state(false);
  let error = $state("");
  let refreshing = $state(false);
  let now = $state(Date.now());
  let busyId = $state("");
  /** The open drawer; `instance` is the snapshot its form starts from (live state comes from `channels`). */
  let drawer = $state<{ instance: ChannelInstance | null; platform: string } | null>(null);
  /** Refreshes overlap (two polls, actions, the button): only the answer to the newest request is applied. */
  let seq = 0;

  // Stale-while-revalidate: the last answers show at once (a revisit, a prefetch), the first refresh replaces them.
  {
    const c = peek<{ channels: ChannelInstance[]; drivers: DriverInfo[]; owners: OwnerIdentity[] }>("channels");
    const s = peek<{ configured: boolean; secrets: Secret[] }>("secrets");
    if (c) {
      channels = c.data.channels; drivers = c.data.drivers; owners = c.data.owners;
      if (s) { secrets = s.data.secrets; vaultConfigured = s.data.configured; }
      loaded = true;
    }
  }

  async function load() {
    const mine = ++seq;
    refreshing = true;
    try {
      const [c, s] = await Promise.all([
        api<{ channels: ChannelInstance[]; drivers: DriverInfo[]; owners: OwnerIdentity[] }>("channels"),
        api<{ configured: boolean; secrets: Secret[] }>("secrets").catch(() => ({ configured: false, secrets: [] as Secret[] })),
      ]);
      if (mine !== seq) return;
      channels = c.channels; drivers = c.drivers; owners = c.owners;
      secrets = s.secrets; vaultConfigured = s.configured;
      error = "";
      loaded = true;
      now = Date.now();
    } catch (err) {
      if (mine === seq) error = errorText(err);
    } finally {
      if (mine === seq) refreshing = false;
    }
  }

  // Polls while the tab is visible; faster while an instance waits for its QR code to be scanned.
  const awaitingQr = $derived(channels.some((channel) => channel.state === "awaiting_qr"));
  $effect(() => {
    untrack(() => void load());
    const poll = setInterval(() => { if (!document.hidden) void load(); }, 10_000);
    const onVisibility = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => { clearInterval(poll); document.removeEventListener("visibilitychange", onVisibility); };
  });
  $effect(() => {
    if (!awaitingQr) return;
    const poll = setInterval(() => { if (!document.hidden) void load(); }, 2500);
    return () => clearInterval(poll);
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

  async function lifecycle(channel: ChannelInstance, action: "start" | "stop" | "restart") {
    busyId = channel.id;
    try {
      const { channel: after } = await api<{ channel: ChannelInstance }>("channels/" + enc(channel.id) + "/" + action, "POST");
      if (action === "stop") toast(t("chan.stoppedToast", { name: channel.name }));
      else reportStart(after, t(action === "start" ? "chan.started" : "chan.restarted", { name: channel.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busyId = "";
      await load();
    }
  }

  async function remove(channel: ChannelInstance) {
    if (!(await confirmAction({ title: t("chan.deleteTitle", { name: channel.name }), body: t("chan.deleteBody"), confirmLabel: t("common.delete"), danger: true }))) return;
    busyId = channel.id;
    try {
      await api("channels/" + enc(channel.id), "DELETE");
      toast(t("chan.deleted", { name: channel.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busyId = "";
    }
    await load();
  }

  const open = (instance: ChannelInstance | null, platform: string) => {
    drawer = { instance: instance ? $state.snapshot(instance) : null, platform };
  };
</script>

<PageHeader title={t("chan.title")} description={t("chan.desc")}>
  {#snippet actions()}
    <button class="btn icon" type="button" onclick={load} disabled={refreshing} title={t("chan.refresh")} aria-label={t("chan.refresh")}>
      <span class:spin={refreshing}><Icon name="refresh" size={15} /></span>
    </button>
    <button class="btn primary" type="button" disabled={drivers.length === 0} title={drivers.length === 0 ? t("chan.noDrivers.title") : undefined}
      onclick={() => open(null, drivers[0]?.platform ?? "")}><Icon name="plus" size={15} />{t("chan.new")}</button>
  {/snippet}
</PageHeader>

{#snippet retry(tone: "warn" | "danger")}
  <Notice {tone}>
    <div class="notice-row">
      <span class="grow">{t("common.loadFailedWith", { error })}</span>
      <button class="btn sm" type="button" onclick={load} disabled={refreshing}>{t("common.retry")}</button>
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
        {#snippet action()}<button class="btn primary" type="button" onclick={() => navigateSafely("extensions", "marketplace")}>{t("chan.noDrivers.cta")}<Icon name="arrow-right" size={14} /></button>{/snippet}
      </Empty>
    </div>
  {/if}

  {#each groups as group (group.driver.platform)}
    {@const capList = caps(group.driver)}
    <Section title={group.driver.name} description={group.driver.description}>
      {#snippet actions()}
        <Badge mono outline>{group.driver.platform}</Badge>
        <button class="btn sm" type="button" onclick={() => open(null, group.driver.platform)}><Icon name="plus" size={13} />{t("chan.group.add")}</button>
      {/snippet}
      <div class="card">
        <div class="card-band">
          <span class="break-anywhere">{t("chan.group.plugin", { plugin: group.driver.pluginId })}</span>
          {#if capList.length}
            <span class="chips" role="group" aria-label={t("chan.group.caps")}><span>{t("chan.group.caps")}</span>{#each capList as cap (cap)}<Badge outline>{cap}</Badge>{/each}</span>
          {/if}
        </div>
        {#if group.items.length === 0}
          <Empty icon="hub" title={t("chan.group.empty")} hint={t("chan.group.emptyHint")}>
            {#snippet action()}<button class="btn sm" type="button" onclick={() => open(null, group.driver.platform)}><Icon name="plus" size={13} />{t("chan.group.add")}</button>{/snippet}
          </Empty>
        {:else}
          <div class="list">
            {#each group.items as channel (channel.id)}
              {@render instanceRow(channel)}
            {/each}
          </div>
        {/if}
      </div>
    </Section>
  {/each}

  {#if orphans.length}
    <Section title={t("chan.orphan.title")} description={t("chan.orphan.desc")}>
      <div class="card"><div class="list">{#each orphans as channel (channel.id)}{@render instanceRow(channel)}{/each}</div></div>
    </Section>
  {/if}

  <div id="owners" class="anchor-target"><OwnerPanel {owners} {channels} onchange={load} /></div>
{/if}

{#snippet instanceRow(channel: ChannelInstance)}
  {@const failure = channelError(channel)}
  {@const busy = busyId === channel.id}
  <div class="list-item">
    <div class="list-body">
      <span class="cell-title">
        <span class="dot {CHANNEL_TONE[channel.state]} {channel.state === 'running' ? 'live' : ''}"></span>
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
        <button class="btn ghost sm" type="button" disabled={busy || !channel.driverAvailable} onclick={() => lifecycle(channel, "restart")}><Icon name="refresh" size={13} />{t("common.restart")}</button>
        <button class="btn ghost sm" type="button" disabled={busy} onclick={() => lifecycle(channel, "stop")}><Icon name="stop" size={13} />{t("common.stop")}</button>
      {:else}
        <button class="btn ghost sm" type="button" disabled={busy || !channel.driverAvailable} onclick={() => lifecycle(channel, "start")}><Icon name="play" size={13} />{t("common.start")}</button>
      {/if}
      <button class="btn ghost sm" type="button" aria-label={t("common.editNamed", { name: channel.name })} onclick={() => open(channel, channel.platform)}><Icon name="edit" size={13} />{t("common.edit")}</button>
      <button class="btn ghost icon sm danger-fg" type="button" disabled={busy} title={t("common.deleteNamed", { name: channel.name })} aria-label={t("common.deleteNamed", { name: channel.name })} onclick={() => remove(channel)}><Icon name="trash" size={14} /></button>
    </div>
  </div>
{/snippet}

{#if drawer}
  <ChannelDrawer instance={drawer.instance} {channels} platform={drawer.platform} {drivers} {secrets} {vaultConfigured} onclose={() => (drawer = null)} onsaved={load} />
{/if}
