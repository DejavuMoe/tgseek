<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import OwnerPanel from "../components/OwnerPanel.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Section from "../components/Section.svelte";
  import { api, enc, errorText } from "../lib/api";
  import { relative } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import type { ChannelInstance, DriverInfo, OwnerIdentity, Secret } from "../lib/types";
  import { confirmAction, navigate, toast } from "../lib/ui.svelte";
  import QrPanel from "./channels/QrPanel.svelte";
  import ChannelDrawer from "./channels/ChannelDrawer.svelte";
  import { CHANNEL_TONE, channelStateLabel, proxyModeLabel } from "./labels";

  let channels = $state<ChannelInstance[]>([]);
  let drivers = $state<DriverInfo[]>([]);
  let owners = $state<OwnerIdentity[]>([]);
  let secrets = $state<Secret[]>([]);
  let vaultConfigured = $state(false);
  let loaded = $state(false);
  let error = $state("");
  let now = $state(Date.now());
  let busyId = $state("");
  let drawer = $state<{ instance: ChannelInstance | null; platform: string } | null>(null);

  async function load() {
    try {
      const [c, s] = await Promise.all([
        api<{ channels: ChannelInstance[]; drivers: DriverInfo[]; owners: OwnerIdentity[] }>("channels"),
        api<{ configured: boolean; secrets: Secret[] }>("secrets").catch(() => ({ configured: false, secrets: [] as Secret[] })),
      ]);
      channels = c.channels; drivers = c.drivers; owners = c.owners;
      secrets = s.secrets; vaultConfigured = s.configured;
      error = "";
      now = Date.now();
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }

  $effect(() => {
    void load();
    const poll = setInterval(load, 10_000);
    return () => clearInterval(poll);
  });

  const awaitingQr = $derived(channels.some((channel) => channel.state === "awaiting_qr"));
  $effect(() => {
    if (!awaitingQr) return;
    const poll = setInterval(load, 2500);
    return () => clearInterval(poll);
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
      await api("channels/" + enc(channel.id) + "/" + action, "POST");
      toast(t(action === "start" ? "chan.started" : action === "stop" ? "chan.stoppedToast" : "chan.restarted", { name: channel.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busyId = "";
      await load();
    }
  }

  async function remove(channel: ChannelInstance) {
    if (!(await confirmAction({ title: t("chan.deleteTitle", { name: channel.name }), body: t("chan.deleteBody"), confirmLabel: t("common.delete"), danger: true }))) return;
    try {
      await api("channels/" + enc(channel.id), "DELETE");
      toast(t("chan.deleted", { name: channel.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    }
    await load();
  }
</script>

<PageHeader title={t("chan.title")} description={t("chan.desc")}>
  {#snippet actions()}
    <button class="btn icon" type="button" onclick={load} title={t("chan.refresh")} aria-label={t("chan.refresh")}><Icon name="refresh" size={15} /></button>
    <button class="btn primary" type="button" disabled={drivers.length === 0} onclick={() => (drawer = { instance: null, platform: drivers[0]?.platform ?? "" })}><Icon name="plus" size={15} />{t("chan.new")}</button>
  {/snippet}
</PageHeader>

{#if error && !loaded}
  <Notice tone="danger">{error}</Notice>
{:else if !loaded}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else}
  {#if error}<Notice tone="warn">{error}</Notice>{/if}

  {#if drivers.length === 0 && channels.length === 0}
    <div class="card">
      <Empty icon="hub" title={t("chan.noDrivers.title")} hint={t("chan.noDrivers.body")}>
        {#snippet action()}<button class="btn primary" type="button" onclick={() => navigate("extensions", "marketplace")}>{t("chan.noDrivers.cta")}<Icon name="arrow-right" size={14} /></button>{/snippet}
      </Empty>
    </div>
  {/if}

  {#each groups as group (group.driver.platform)}
    <Section title={group.driver.name} description={group.driver.description}>
      {#snippet actions()}
        <Badge mono outline>{group.driver.platform}</Badge>
        <button class="btn sm" type="button" onclick={() => (drawer = { instance: null, platform: group.driver.platform })}><Icon name="plus" size={13} />{t("chan.group.add")}</button>
      {/snippet}
      <div class="card">
        <div class="card-band">
          <span class="break-anywhere">{t("chan.group.plugin", { plugin: group.driver.pluginId })}</span>
          <span class="chips">{#each caps(group.driver) as cap}<Badge outline>{cap}</Badge>{/each}</span>
        </div>
        {#if group.items.length === 0}
          <Empty icon="hub" title={t("chan.group.empty")} />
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

  <OwnerPanel {owners} {channels} onchange={load} />
{/if}

{#snippet instanceRow(channel: ChannelInstance)}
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
        <span>{channel.health?.lastInboundAt ? t("chan.row.lastMsg", { when: relative(channel.health.lastInboundAt, now) }) : t("chan.row.noMsg")}</span>
      </span>
      {#if channel.health?.lastError}<span class="cell-error clamp-3" title={channel.health.lastError}>{channel.health.lastError}</span>{/if}
      <QrPanel {channel} />
    </div>
    <div class="row-actions">
      {#if channel.running}
        <button class="btn ghost sm" type="button" disabled={busyId === channel.id} onclick={() => lifecycle(channel, "restart")}><Icon name="refresh" size={13} />{t("common.restart")}</button>
        <button class="btn ghost sm" type="button" disabled={busyId === channel.id} onclick={() => lifecycle(channel, "stop")}><Icon name="stop" size={13} />{t("common.stop")}</button>
      {:else}
        <button class="btn ghost sm" type="button" disabled={busyId === channel.id || !channel.driverAvailable} onclick={() => lifecycle(channel, "start")}><Icon name="play" size={13} />{t("common.start")}</button>
      {/if}
      <button class="btn ghost sm" type="button" onclick={() => (drawer = { instance: channel, platform: channel.platform })}><Icon name="edit" size={13} />{t("common.edit")}</button>
      <button class="btn ghost icon sm danger-fg" type="button" title={t("common.delete")} aria-label={t("common.delete")} onclick={() => remove(channel)}><Icon name="trash" size={14} /></button>
    </div>
  </div>
{/snippet}

{#if drawer}
  <ChannelDrawer instance={drawer.instance} platform={drawer.platform} {drivers} {secrets} {vaultConfigured} onclose={() => (drawer = null)} onsaved={load} />
{/if}
