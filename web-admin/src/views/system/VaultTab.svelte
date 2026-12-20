<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import type { IconName } from "../../components/icons.generated";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import { api, enc, errorText, loadTemplates } from "../../lib/api";
  import { dataOf, fail, idle, loading as pending, settle, type AsyncState } from "../../lib/async-state";
  import { codeList, datetime, datetimeFull, joinList, sentences } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { kindRefused } from "../../lib/secrets";
  import type { ChannelInstance, DriverInfo, McpServerView, Playbook, Secret, SecretConsumers } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { exclusive } from "../../lib/inflight";
  import { SvelteSet } from "svelte/reactivity";
  import { secretKindLabel } from "../labels";
  import SecretDrawer from "./SecretDrawer.svelte";

  let configured = $state(true);
  let secrets = $state<Secret[]>([]);
  type Channels = { channels: ChannelInstance[]; drivers?: DriverInfo[] };
  let templates = $state<AsyncState<Playbook[]>>(idle);
  let consumers = $state<AsyncState<SecretConsumers>>(idle);
  let channels = $state<AsyncState<Channels>>(idle);
  let servers = $state<AsyncState<McpServerView[]>>(idle);
  const playbooks = $derived(dataOf(templates) ?? []);
  const catalog = $derived(dataOf(consumers));
  const issues = $derived([
    [t("vault.type.template"), templates], [t("vault.col.consumers"), consumers],
    [t("vault.type.channel"), channels], [t("vault.type.mcp"), servers],
  ] as const);
  const live = $derived.by(() => {
    const known = new Set(catalog?.consumers.map((consumer) => consumer.id));
    const ch = dataOf(channels);
    const driverKinds = new Map(ch?.drivers?.map((driver) => [driver.pluginId, driver.secretKinds]));
    return [
      ...(ch?.channels ?? []).map((channel) => {
        const kinds = driverKinds.get(channel.pluginId);
        return { id: "channel:" + channel.id, type: "channel" as const, label: channel.name || channel.id, installed: true, ...(kinds ? { kinds: [...kinds] } : {}) };
      }),
      ...(dataOf(servers) ?? []).map((server) => ({ id: "mcp:" + server.id, type: "mcp" as const, label: server.name, installed: true })).filter((consumer) => !known.has(consumer.id)),
      ...[{ id: "tool:web_search", type: "tool" as const, label: t("srch.consumer"), installed: true }].filter((consumer) => !known.has(consumer.id)),
    ];
  });
  let loaded = $state(false);
  /** False until the list arrived once: a failed first load is an error state, not an empty vault. */
  let listed = $state(false);
  let loading = $state(false);
  let error = $state("");
  let editing = $state<{ secret: Secret | null } | null>(null);
  /** A save and a delete can reload at the same time; only the newest answer is shown. */
  let loadSeq = 0;

  async function load() {
    const seq = ++loadSeq;
    loading = true;
    templates = pending(templates, seq);
    consumers = pending(consumers, seq);
    channels = pending(channels, seq);
    servers = pending(servers, seq);
    function resolve<T>(state: AsyncState<T>, answer: PromiseSettledResult<T>) {
      return answer.status === "fulfilled" ? settle(state, seq, answer.value, Date.now()) : fail(state, seq, errorText(answer.reason));
    }
    try {
      const [s, p, c, ch, mcp] = await Promise.allSettled([
        api<{ configured: boolean; secrets: Secret[] }>("secrets"),
        loadTemplates<Playbook>(),
        api<SecretConsumers>("secrets/consumers"),
        api<Channels>("channels"),
        api<{ servers: McpServerView[] }>("mcp/servers").then((r) => r.servers),
      ]);
      if (seq !== loadSeq) return;
      templates = resolve(templates, p);
      consumers = resolve(consumers, c);
      channels = resolve(channels, ch);
      servers = resolve(servers, mcp);
      if (s.status === "rejected") throw s.reason;
      listed = true;
      configured = s.value.configured;
      secrets = s.value.secrets;
      error = "";
    } catch (err) {
      if (seq === loadSeq) error = errorText(err);
    } finally {
      if (seq === loadSeq) { loaded = true; loading = false; }
    }
  }
  void load();

  const CONSUMER_ICONS: Record<string, IconName> = { template: "layers", plugin: "box", tool: "zap", mcp: "plug", channel: "radio" };
  const typeLabel = (type: string) => t(type === "template" ? "vault.type.template" : type === "plugin" ? "vault.type.plugin" : type === "tool" ? "vault.type.tool" : type === "mcp" ? "vault.type.mcp" : "vault.type.channel");

  /**
   * Display data of one saved consumer (`<type>:<id>`, or `*` for every template) of `secret`. `gone` comes from the
   * service (the consumer no longer exists); `refused` when the consumer declares secret kinds and this one is not
   * among them, so the vault would not release it there.
   */
  function consumerView(raw: string, secret: Secret) {
    if (raw === "*") return { icon: "layers" as IconName, label: t("vault.allTemplates"), title: t("vault.allTemplatesTip"), live: true, gone: false, refused: false };
    const id = /^(?:template|plugin|tool|mcp|channel):/.test(raw) ? raw : "template:" + raw;
    const type = id.slice(0, id.indexOf(":"));
    const found = [...(catalog?.consumers ?? []), ...live].find((consumer) => consumer.id === id);
    const gone = secret.missingConsumers?.includes(raw) ?? false;
    const unknown = consumers.status !== "ready" || (type === "channel" && channels.status !== "ready")
      || (type === "mcp" && servers.status !== "ready") || (type === "template" && templates.status !== "ready");
    const refused = !gone && !unknown && kindRefused(found, secret.kind);
    const note = gone ? t("vault.goneTip") : refused ? t("vault.kindRefusedTip", { kinds: codeList((found?.kinds ?? []).map(secretKindLabel)) || t("vault.kindsNone") })
      : unknown ? t("vault.unknown") : found ? "" : t("vault.notRunningTip");
    return {
      icon: CONSUMER_ICONS[type] ?? "layers", label: found?.label ?? id.slice(type.length + 1),
      title: joinList([typeLabel(type) + " " + id, note]),
      live: unknown ? null : Boolean(found), gone, refused,
    };
  }

  /** The saved consumers of `secret` that exist but never get a secret of its kind (OPS-03). */
  const refusedOf = (secret: Secret) => secret.allowedConsumers.filter((raw) => consumerView(raw, secret).refused);
  /** Whether `secret` lists a consumer that cannot use it: one that is gone, or one that refuses its kind. */
  const prunable = (secret: Secret) => Boolean(secret.missingConsumers?.length) || refusedOf(secret).length > 0;

  /**
   * Removes the consumers that cannot use the secret: those the service reports gone and those that refuse its kind.
   * The value and every other consumer stay as they are.
   */
  /**
   * v0.6.37: a prune or a delete on its way, by key, held until the list is back: a second click on the same secret
   * never sends a second request that answers "not found".
   */
  const requests = new SvelteSet<string>();
  const pruneKey = (secret: Secret) => "prune:" + secret.name;
  const deleteKey = (secret: Secret) => "delete:" + secret.name;
  /** Whether a prune or a delete of `secret` is on its way: both of its buttons wait. */
  const inFlight = (secret: Secret) => requests.has(pruneKey(secret)) || requests.has(deleteKey(secret));

  async function prune(secret: Secret) {
    if (inFlight(secret)) return;
    const label = (raw: string) => consumerView(raw, secret).label;
    const gone = (secret.missingConsumers ?? []).map(label);
    const refused = refusedOf(secret);
    if (!gone.length && !refused.length) return;
    const body = sentences(
      gone.length ? t("vault.pruneBodyGone", { names: codeList(gone) }) : "",
      refused.length ? t("vault.pruneBodyRefused", { names: codeList(refused.map(label)) }) : "",
      t("vault.pruneBodyKept"),
    );
    // The key is held from the question on: a second click never opens a second dialog; a "no" gives it back.
    await exclusive(requests, pruneKey(secret), async () => {
      if (!(await confirmAction({ title: t("vault.pruneTitle", { name: secret.name }), body, confirmLabel: t("vault.pruneConfirm") }))) return;
      try {
        const result = await api<{ removed: string[] }>("secrets/" + enc(secret.name) + "/prune", "POST", refused.length ? { refused } : undefined);
        toast(t("vault.pruned", { name: secret.name, n: result.removed.length }));
      } catch (err) {
        toast(errorText(err), "danger");
        return;
      }
      await load();
    });
  }

  async function removeSecret(secret: Secret) {
    if (inFlight(secret)) return;
    // Name who loses access, so the operator sees what the deletion breaks.
    const users = secret.allowedConsumers.map((raw) => consumerView(raw, secret).label);
    const body = users.length ? t("vault.deleteBodyUsed", { names: codeList(users) }) : t("vault.deleteBody");
    await exclusive(requests, deleteKey(secret), async () => {
      if (!(await confirmAction({ title: t("vault.deleteTitle", { name: secret.name }), body, confirmLabel: t("vault.deleteConfirm"), danger: true }))) return;
      try {
        await api("secrets/" + enc(secret.name), "DELETE");
        toast(t("vault.deleted", { name: secret.name }));
      } catch (err) {
        toast(errorText(err), "danger");
        return;
      }
      await load();
    });
  }
</script>

{#if !loaded}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else if !listed}
  <!-- The first load failed: say so and offer a retry instead of an empty vault with an "Add" call to action. -->
  <Section title={t("vault.title")} description={t("vault.desc")}>
    <div class="card">
      <Empty icon="alert" title={t("common.loadFailed")} hint={error}>
        {#snippet action()}<button class="btn" type="button" disabled={loading} onclick={() => void load()}><Icon name="refresh" size={14} />{t("common.retry")}</button>{/snippet}
      </Empty>
    </div>
  </Section>
{:else}
  <Section title={t("vault.title")} description={t("vault.desc")}>
    {#snippet actions()}
      <button class="btn primary sm" type="button" disabled={!configured} onclick={() => (editing = { secret: null })}><Icon name="plus" size={14} />{t("vault.add")}</button>
    {/snippet}
    {#if error}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error })}</span>
          <button class="btn sm" type="button" disabled={loading} onclick={() => void load()}>{t("common.retry")}</button>
        </div>
      </Notice>
    {/if}
    {#each issues as [label, state]}
      {#if state.status === "error"}
        <Notice tone="danger">
          <div class="notice-row">
            <span class="grow">{label} — {t("common.loadFailedWith", { error: state.message })}</span>
            <button class="btn sm" type="button" disabled={loading} onclick={() => void load()}>{t("common.retry")}</button>
          </div>
        </Notice>
      {/if}
    {/each}
    {#if !configured}
      <Notice tone="warn"><span><strong>{t("vault.unavailableTitle")}</strong> {t("vault.unavailableBody")}</span></Notice>
    {/if}
    <div class="card table-scroll">
      <table class="table">
        <thead><tr><th>{t("vault.col.secret")}</th><th>{t("vault.col.consumers")}</th><th class="cell-nowrap">{t("vault.col.updated")}</th><th class="cell-actions">{t("vault.col.actions")}</th></tr></thead>
        <tbody>
          {#each secrets as secret (secret.name)}
            <tr>
              <td class="cell-primary">
                <div class="cell">
                  <span class="cell-title"><Icon name="lock" size={14} /><IdText text={secret.name} /></span>
                  <span class="cell-sub">
                    <span title={secret.kind}>{secretKindLabel(secret.kind)}</span>
                    {#if secret.headerHint}<span class="mono" title={t("vault.headerHint")}>{secret.headerHint}</span>{/if}
                    {#if secret.bindings?.length}<span title={t("vault.bindingsTip")}>{t("vault.bindings", { n: secret.bindings.length })}</span>{/if}
                  </span>
                  {#if secret.description}<span class="cell-sub cell-note" title={secret.description}>{secret.description}</span>{/if}
                </div>
              </td>
              <td>
                <span class="row wrap">
                  {#each secret.allowedConsumers as raw (raw)}
                    {@const consumer = consumerView(raw, secret)}
                    <Badge tone={consumer.refused ? "danger" : consumer.gone ? "warn" : "neutral"} outline={!consumer.live && !consumer.gone} title={consumer.title}>
                      <Icon name={consumer.icon} size={12} />{consumer.label}{#if consumer.gone}<span>{t("vault.gone")}</span>{:else if consumer.refused}<span>{t("vault.kindRefused")}</span>{:else if consumer.live === null}<span class="fg-2">{t("vault.unknown")}</span>{:else if !consumer.live}<span class="fg-2">{t("vault.notRunning")}</span>{/if}
                    </Badge>
                  {:else}
                    <Badge tone="warn" title={t("vault.unassignedTip")}>{t("vault.unassigned")}</Badge>
                  {/each}
                </span>
              </td>
              <td class="tnum fg-2 cell-nowrap" title={datetimeFull(secret.updatedAt)}>{datetime(secret.updatedAt)}</td>
              <td class="cell-actions">
                <div class="row-actions">
                  {#if prunable(secret)}
                    <button class="btn ghost" type="button" disabled={!configured || inFlight(secret)} title={t("vault.pruneTip")} aria-label={t("vault.pruneNamed", { name: secret.name })} onclick={() => prune(secret)}>{t("vault.prune")}</button>
                  {/if}
                  <button class="btn ghost" type="button" disabled={!configured} aria-label={t("common.editNamed", { name: secret.name })} onclick={() => (editing = { secret })}>{t("common.edit")}</button>
                  <button class="btn ghost danger" type="button" disabled={!configured || inFlight(secret)} aria-label={t("common.deleteNamed", { name: secret.name })} onclick={() => removeSecret(secret)}>{t("common.delete")}</button>
                </div>
              </td>
            </tr>
          {:else}
            <tr>
              <td class="empty-cell" colspan="4">
                <Empty icon="lock" title={t("vault.emptyTitle")} hint={t("vault.emptyHint")}>
                  {#snippet action()}
                    {#if configured}<button class="btn" type="button" onclick={() => (editing = { secret: null })}><Icon name="plus" size={14} />{t("vault.add")}</button>{/if}
                  {/snippet}
                </Empty>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </Section>
{/if}

{#if editing}
  <SecretDrawer secret={editing.secret} {playbooks} {catalog} {live} onclose={() => (editing = null)} onsaved={() => { editing = null; load(); }} />
{/if}
