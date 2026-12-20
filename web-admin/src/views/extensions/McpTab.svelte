<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import HoldButton from "../../components/HoldButton.svelte";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, ApiError, enc, errorText } from "../../lib/api";
  import { dataOf, errorOf, fail, idle, loading as loadingState, settle, type AsyncState } from "../../lib/async-state";
  import { joinList, relative } from "../../lib/format";
  import { t, type Key } from "../../lib/i18n.svelte";
  import { confinementRoute, type ConfinementRoute } from "../../lib/mcp-network";
  import { closeIf, none, type Overlay } from "../../lib/overlay";
  import type { McpServerStatus, McpServerView, McpToolView } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { capLabel, proxyModeLabel } from "../labels";
  import McpServerDrawer from "./McpServerDrawer.svelte";

  /** What is on top of the list: the drawer for a new server or for one that exists, never both. */
  type OverMap = { add: object; edit: { server: McpServerView } };
  type Over = Overlay<OverMap>;

  /** Every answer carries the next number: an older one never replaces a newer (a reload over a drawer's save). */
  let counter = 0;
  let listState = $state<AsyncState<McpServerView[]>>(idle);
  let supported = $state(true);
  let overlay = $state<Over>(none);
  const servers = $derived(dataOf(listState));
  const error = $derived(errorOf(listState));
  const loading = $derived(listState.status === "loading");
  let open = $state<Record<string, boolean>>({});
  let busy = $state<Record<string, boolean>>({});
  /** Only a sync spins the sync icon; toggling or deleting just disables the row. */
  let syncing = $state<Record<string, boolean>>({});
  /** Servers whose ask list is being saved. */
  let askBusy = $state<Record<string, boolean>>({});
  /** Tool switches of a server on their way to the service, counted. */
  let toolSaves = $state<Record<string, number>>({});
  /**
   * A server's ask list is saved whole, from the list on screen. So that save never overlaps another change of the
   * same server: a second one would be built from a list the first has not updated yet and undo it, and an answer
   * that arrives late would put an older list back on screen.
   */
  const askLocked = (id: string) => locked(id);
  /**
   * v0.6.37: one lock for every control of a server. Each change answers with the whole server and replaces it on
   * screen, so while any change of a server is on its way (a sync, the enable switch, a delete, the ask list or a
   * tool switch) nothing else of that server can start: a later answer built before it can never put an older
   * write or destructive policy back on screen.
   */
  function locked(id: string): boolean {
    return Boolean(busy[id] || askBusy[id] || toolSaves[id]);
  }

  async function load() {
    const mine = ++counter;
    listState = loadingState(listState, mine);
    try {
      const next = (await api<{ servers: McpServerView[] }>("mcp/servers")).servers;
      listState = settle(listState, mine, next, Date.now());
      supported = true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) { supported = false; listState = settle(listState, mine, [], Date.now()); return; }
      // The list on screen stays; on a first failure there is none, so the page shows a retry instead of "no servers yet".
      listState = fail(listState, mine, errorText(err));
    }
  }
  void load();

  /** The list after a change the service just confirmed: newer than any reload that was on the way. */
  function change(update: (current: McpServerView[]) => McpServerView[]) {
    listState = settle(listState, ++counter, update(servers ?? []), Date.now());
  }

  /** A drawer may have created a server before a later step failed; the list is reloaded so it shows up. */
  function closeAdd() {
    overlay = closeIf<OverMap>(overlay, "add");
    void load();
  }

  function replace(next: McpServerView) {
    change((current) => current.map((s) => (s.id === next.id ? next : s)));
  }

  const STATUS: Record<McpServerStatus, { tone: "ok" | "warn" | "danger" | "neutral"; label: () => string; tip: () => string }> = {
    connected: { tone: "ok", label: () => t("mcp.status.connected"), tip: () => t("mcp.status.connected.tip") },
    idle: { tone: "warn", label: () => t("mcp.status.idle"), tip: () => t("mcp.status.idle.tip") },
    error: { tone: "danger", label: () => t("mcp.status.error"), tip: () => t("mcp.status.error.tip") },
    disabled: { tone: "neutral", label: () => t("mcp.status.disabled"), tip: () => t("mcp.status.disabled.tip") },
  };

  async function toggle(server: McpServerView, enabled: boolean) {
    if (!enabled && !(await confirmAction({
      title: t("mcp.disableTitle", { name: server.name }),
      body: t("mcp.disableBody", { n: server.tools.filter((tool) => tool.registered).length }),
      confirmLabel: t("common.disable"),
    }))) return;
    if (locked(server.id)) return;
    busy[server.id] = true;
    try {
      const res = await api<{ server: McpServerView }>("mcp/servers/" + enc(server.id), "PATCH", { enabled });
      replace(res.server);
      // Switching on saves and syncs in one go: a failed first sync still leaves the server on.
      if (enabled && res.server.status === "error") toast(t("mcp.enableFailed", { name: server.name, error: res.server.lastError ?? t("mcp.unknownError") }), "danger");
      else toast(t(enabled ? "mcp.enabledToast" : "mcp.disabledToast", { name: server.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy[server.id] = false;
    }
  }

  async function sync(server: McpServerView) {
    if (locked(server.id)) return;
    busy[server.id] = true;
    syncing[server.id] = true;
    try {
      const next = (await api<{ server: McpServerView }>("mcp/servers/" + enc(server.id) + "/sync", "POST")).server;
      replace(next);
      if (next.status === "error") toast(t("mcp.syncFailed", { error: next.lastError ?? t("mcp.unknownError") }), "danger");
      else toast(t("mcp.synced", { name: next.name, n: next.tools.length }));
    } catch (err) {
      toast(t("mcp.syncFailed", { error: errorText(err) }), "danger");
    } finally {
      busy[server.id] = false;
      syncing[server.id] = false;
    }
  }

  /** A delete holds the server's lock too: no switch of the server starts while it is on its way. */
  async function remove(server: McpServerView) {
    busy[server.id] = true;
    try {
      await api("mcp/servers/" + enc(server.id), "DELETE");
    } finally {
      busy[server.id] = false;
    }
  }

  async function setTool(server: McpServerView, tool: McpToolView, patch: { enabled?: boolean; read?: boolean; write?: boolean; destructive?: boolean }) {
    if (patch.destructive && !(await confirmAction({
      title: t("mcp.tool.destructive.title", { name: tool.name }),
      body: t("mcp.tool.destructive.body"),
      confirmLabel: t("mcp.tool.destructive.allow"),
      danger: true,
    }))) return;
    const key = server.id + "/" + tool.name;
    if (busy[key] || locked(server.id)) return;
    busy[key] = true;
    toolSaves[server.id] = (toolSaves[server.id] ?? 0) + 1;
    try {
      replace((await api<{ server: McpServerView }>("mcp/servers/" + enc(server.id) + "/tools/" + enc(tool.remoteName), "PUT", patch)).server);
      toast(t("mcp.tool.updated", { name: tool.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy[key] = false;
      toolSaves[server.id] = Math.max(0, (toolSaves[server.id] ?? 1) - 1);
    }
  }

  /** A tool on the server's `askTools`: offered, but every call waits for an operator's Approve button. */
  const asks = (server: McpServerView, tool: McpToolView) => tool.askRequired ?? (server.askTools ?? []).includes(tool.remoteName);
  const askCount = (server: McpServerView) => server.tools.filter((tool) => asks(server, tool)).length;

  /** The whole `askTools` list is saved: the service validates the configuration again, as for any other edit. */
  async function setAsk(server: McpServerView, tool: McpToolView, on: boolean) {
    if (askLocked(server.id)) return;
    // Asking first also offers the tool: for a destructive one that is said before it is switched on.
    if (on && tool.destructive && !(await confirmAction({
      title: t("mcp.tool.ask.destructiveTitle", { name: tool.name }),
      body: t("mcp.tool.ask.destructiveBody"),
      confirmLabel: t("mcp.tool.ask"),
      danger: true,
    }))) return;
    // The question was open for a while: the server is looked up again, and its list is the one on screen now.
    const current = (servers ?? []).find((item) => item.id === server.id);
    if (!current || askLocked(current.id)) return;
    askBusy[current.id] = true;
    try {
      const listed = current.askTools ?? [];
      const askTools = on ? [...new Set([...listed, tool.remoteName])] : listed.filter((name) => name !== tool.remoteName);
      replace((await api<{ server: McpServerView }>("mcp/servers/" + enc(current.id), "PATCH", { askTools })).server);
      toast(t(on ? "mcp.tool.ask.onToast" : "mcp.tool.ask.offToast", { name: tool.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      askBusy[current.id] = false;
    }
  }

  /** How a confined stdio server reaches the network, in the console's own words: never the service's raw value. */
  const NETWORK: Record<ConfinementRoute, Key> = { proxy: "mcp.net.proxy", direct: "mcp.net.direct", offline: "mcp.net.offline", other: "mcp.net.other" };
  const networkLabel = (network: string) => t(NETWORK[confinementRoute(network)]);

  const transportLabel = (transport: string) => t(transport === "stdio" ? "mcpd.transport.stdio" : transport === "sse" ? "mcpd.transport.sse" : "mcpd.transport.streamable-http");
  const writable = (server: McpServerView) => server.tools.filter((tool) => !tool.readOnly).length;
  // The destructive switch shows what the operator allowed, not the effective result: such a tool also needs the
  // dangerous-tool switch and owner-DM-only. Allowing it covers writing too, so it gets no separate write switch.
  const destructiveListed = (server: McpServerView, tool: McpToolView) => server.allowedDestructiveTools.includes(tool.remoteName);
  /** Allowed by the operator but still held back by the dangerous-tool switch or owner-DM-only. */
  const heldBack = (server: McpServerView, tool: McpToolView) =>
    tool.enabled && tool.destructive && (destructiveListed(server, tool) || asks(server, tool)) && !tool.destructiveAllowed;
  /** A read-only tool waits for the operator unless the server is trusted (the server's hint alone enables nothing). */
  const awaitingApproval = (server: McpServerView, tool: McpToolView) => tool.enabled && tool.readOnly && !tool.destructive && !server.trusted && !tool.writeAllowed;
  const endpoint = (server: McpServerView) => (server.transport === "stdio" ? [server.command, ...server.args].filter(Boolean).join(" ") : (server.url ?? ""));
</script>

<Section title={t("mcp.title")} description={t("mcp.desc")}>
  <!-- Adding waits for the list: the drawer checks a new id against the servers that already exist. -->
  {#snippet actions()}<button class="btn sm primary" type="button" disabled={!supported || servers === null} onclick={() => (overlay = { kind: "add" })}><Icon name="plus" size={14} />{t("mcp.add")}</button>{/snippet}

  {#if error && servers}<Notice tone="danger">{t("common.loadFailedWith", { error })}</Notice>{/if}
  {#if !supported}
    <Notice tone="warn">{t("mcp.notSupported")}</Notice>
  {:else if servers === null && error}
    <div class="card">
      <Empty icon="alert" title={t("common.loadFailed")} hint={error}>
        {#snippet action()}<button class="btn" type="button" disabled={loading} onclick={() => void load()}><span class:spin={loading}><Icon name="refresh" size={14} /></span>{t("common.retry")}</button>{/snippet}
      </Empty>
    </div>
  {:else if servers === null}
    <div class="card card-body"><div class="skeleton"><span></span><span></span></div></div>
  {:else if servers.length === 0}
    <div class="card">
      <Empty icon="server" title={t("mcp.empty")} hint={t("mcp.emptyHint")}>
        {#snippet action()}<button class="btn" type="button" onclick={() => (overlay = { kind: "add" })}><Icon name="plus" size={14} />{t("mcp.add")}</button>{/snippet}
      </Empty>
    </div>
  {:else}
    <div class="stack">
      {#each servers as server (server.id)}
        {@const st = STATUS[server.status]}
        <article class="card mcp-card">
          <div class="mcp-head">
            <div class="grow stack">
              <span class="setting-title">
                <span class="dot {st.tone === 'neutral' ? 'off' : st.tone}"></span><span class="break-anywhere">{server.name}</span>
                <Badge mono>{server.id}</Badge>
                <Badge tone={st.tone} title={st.tip()}>{st.label()}</Badge>
                <Badge outline>{transportLabel(server.transport)}</Badge>
                {#if server.allowPrivateNetwork}<Badge tone="warn" title={t("mcp.privNetTip")}>{t("mcp.privNet")}</Badge>{/if}
                {#if server.ownerDmOnly}<Badge title={t("mcp.dmOnlyTip")}><Icon name="lock" size={12} />{t("mcp.dmOnly")}</Badge>{/if}
                {#if server.trusted}<Badge tone="warn" outline title={t("mcp.trustedTip")}>{t("mcp.trusted")}</Badge>{/if}
              </span>
              <span class="setting-desc mono truncate" title={endpoint(server)}>{endpoint(server)}</span>
              <span class="chips">
                {#if server.transport === "stdio"}
                  {@const envSecrets = Object.values(server.envSecrets)}
                  <!-- A child process gets its credentials as environment variables and makes its own connections. -->
                  <Badge outline title={envSecrets.length ? envSecrets.join(", ") : undefined}>{envSecrets.length ? t("mcp.envSecrets", { n: envSecrets.length }) : t("mcp.noSecret")}</Badge>
                  <!-- Where the service says how the process is confined (Linux, Landlock), that replaces the general remark. -->
                  {#if server.confinement?.confined}
                    {@const network = server.confinement.network}
                    <Badge tone="ok" outline title={t("mcp.confinedTip")}><Icon name="shield" size={12} />{network ? t("mcp.confinedNet", { network: networkLabel(network) }) : t("mcp.confined")}</Badge>
                  {:else}
                    {#if server.confinement}<Badge tone="warn" title={t("mcp.unconfinedTip")}><Icon name="alert" size={12} />{t("mcp.unconfined")}</Badge>{/if}
                    <Badge outline title={t("mcp.ownNetworkTip")}>{t("mcp.ownNetwork")}</Badge>
                  {/if}
                {:else}
                  <Badge outline>{server.secretName ? t("mcp.secret", { name: server.secretName }) : t("mcp.noSecret")}</Badge>
                  <Badge outline title={t("mcpd.proxy")}>{proxyModeLabel(server.proxyMode)}</Badge>
                {/if}
                <Badge outline>{t("mcp.timeout", { n: Math.round(server.timeoutMs / 1000) })}</Badge>
                <Badge outline title={t("mcp.caps")}><Icon name="shield" size={12} />{joinList(server.capabilities.map(capLabel))}</Badge>
                {#if server.lastSyncAt}<span class="fg-2 tnum">{t("mcp.lastSync", { when: relative(server.lastSyncAt) })}</span>{/if}
              </span>
              {#if server.lastError}<span class="plugin-note danger"><Icon name="alert" size={14} /><span>{t("mcp.failed", { error: server.lastError })}</span></span>{/if}
            </div>
            <div class="mcp-actions">
              <button class="btn sm" type="button" disabled={locked(server.id) || !server.enabled} title={server.enabled ? t("mcp.syncTip") : t("mcp.syncOff")} onclick={() => sync(server)}>
                <span class:spin={syncing[server.id]}><Icon name="refresh" size={14} /></span>{syncing[server.id] ? t("mcp.syncing") : t("mcp.sync")}
              </button>
              <button class="btn sm" type="button" disabled={locked(server.id)} onclick={() => (overlay = { kind: "edit", server })}>{t("common.configure")}</button>
              <HoldButton class="btn ghost icon sm danger" icon="trash" iconOnly label={t("common.deleteNamed", { name: server.name })} hint={t("mcp.deleteBody", { n: server.tools.length })} disabled={locked(server.id)}
                action={() => remove(server)} ondone={() => change((current) => current.filter((s) => s.id !== server.id))} />
              <Switch checked={server.enabled} disabled={locked(server.id)} label={t(server.enabled ? "inst.disableLabel" : "inst.enableLabel", { name: server.name })} onchange={(v) => toggle(server, v)} />
            </div>
          </div>
          <button class="mcp-toggle" type="button" aria-expanded={open[server.id] ?? false} onclick={() => (open[server.id] = !(open[server.id] ?? false))}>
            <span class="term-chev" class:flip={open[server.id]}><Icon name="chevron-down" size={14} /></span>
            {t("mcp.toolsToggle", { n: server.tools.length })}{writable(server) ? t("mcp.toolsWritable", { n: writable(server) }) : ""}{askCount(server) ? t("mcp.toolsAsk", { n: askCount(server) }) : ""}
          </button>
          {#if open[server.id]}
            <div class="settings mcp-tools">
              {#if server.tools.length}<div class="setting nested mcp-note"><span class="setting-desc">{t("mcp.tool.askNote")}</span></div>{/if}
              {#each server.tools as tool (tool.name)}
                {@const key = server.id + "/" + tool.name}
                {@const ask = asks(server, tool)}
                {@const saving = busy[key] || locked(server.id)}
                <div class="setting nested">
                  <div class="setting-text">
                    <span class="setting-title">
                      <IdText text={tool.name} />
                      <Badge tone={tool.readOnly ? "ok" : "warn"}>{tool.readOnly ? t("mcp.tool.readonly") : t("mcp.tool.write")}</Badge>
                      {#if tool.destructive}<Badge tone="danger" title={t("mcp.tool.destructiveTip")}>{t("mcp.tool.destructive")}</Badge>{/if}
                      {#if ask}<Badge tone="accent" title={t("mcp.tool.askTip")}>{t("mcp.tool.askBadge")}</Badge>{/if}
                      {#if heldBack(server, tool)}<Badge tone="warn" outline title={t("mcp.tool.heldBackTip")}>{t("mcp.tool.heldBack")}</Badge>
                      {:else if awaitingApproval(server, tool)}<Badge tone="warn" outline title={t("mcp.tool.pendingTip")}>{t("mcp.tool.pending")}</Badge>
                      {:else if tool.enabled && !tool.registered}<Badge outline title={t("mcp.tool.unregisteredTip")}>{t("mcp.tool.unregistered")}</Badge>{/if}
                    </span>
                    {#if tool.description}<span class="setting-desc">{tool.description}</span>{/if}
                  </div>
                  <div class="setting-control mcp-tool-controls">
                    <!-- A trusted server's read-only hints need no approval, so its read-only tools get no switch. -->
                    {#if tool.readOnly && !tool.destructive && !server.trusted}
                      <label class="inline-switch" title={ask ? t("mcp.tool.askCovers") : undefined}><span>{t("mcp.tool.read.allow")}</span>
                        <Switch checked={tool.writeAllowed} disabled={saving || !tool.enabled || ask} label={t("mcp.tool.read.allow") + " " + tool.name} onchange={(v) => setTool(server, tool, { read: v })} /></label>
                    {/if}
                    {#if !tool.readOnly && !tool.destructive}
                      <label class="inline-switch" title={ask ? t("mcp.tool.askCovers") : undefined}><span>{t("mcp.tool.write.allow")}</span>
                        <Switch checked={tool.writeAllowed} disabled={saving || !tool.enabled || ask} label={t("mcp.tool.write.allow") + " " + tool.name} onchange={(v) => setTool(server, tool, { write: v })} /></label>
                    {/if}
                    {#if tool.destructive}
                      <label class="inline-switch"><span>{t("mcp.tool.destructive.allow")}</span>
                        <Switch checked={destructiveListed(server, tool)} disabled={saving || !tool.enabled} label={t("mcp.tool.destructive.allow") + " " + tool.name} onchange={(v) => setTool(server, tool, { destructive: v })} /></label>
                    {/if}
                    <label class="inline-switch" title={t("mcp.tool.askTip")}><span>{t("mcp.tool.ask")}</span>
                      <Switch checked={ask} disabled={askLocked(server.id) || !tool.enabled} label={t("mcp.tool.ask") + " " + tool.name} onchange={(v) => setAsk(server, tool, v)} /></label>
                    <label class="inline-switch"><span>{t("mcp.tool.on")}</span>
                      <Switch checked={tool.enabled} disabled={saving} label={t("mcp.tool.on") + " " + tool.name} onchange={(v) => setTool(server, tool, { enabled: v })} /></label>
                  </div>
                </div>
              {:else}
                <div class="setting nested"><span class="setting-desc">{server.enabled ? t("mcp.toolsEmpty") : t("mcp.toolsEmptyOff")}</span></div>
              {/each}
            </div>
          {/if}
        </article>
      {/each}
    </div>
  {/if}
</Section>

{#if overlay.kind === "add"}<McpServerDrawer existingIds={(servers ?? []).map((s) => s.id)} onclose={closeAdd} onsaved={(server) => { overlay = closeIf<OverMap>(overlay, "add"); change((current) => [...current.filter((s) => s.id !== server.id), server]); }} />{/if}
{#if overlay.kind === "edit"}<McpServerDrawer server={overlay.server} onclose={() => (overlay = closeIf<OverMap>(overlay, "edit"))} onsaved={(server) => { overlay = closeIf<OverMap>(overlay, "edit"); replace(server); }} />{/if}

<style>
  /* One line above a server's tools, in line with their names: what "ask before running" means for all of them. */
  .setting.nested.mcp-note { min-height: 0; padding-block: 10px; }
</style>
