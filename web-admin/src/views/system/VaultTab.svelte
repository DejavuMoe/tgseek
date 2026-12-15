<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import { api, enc, errorText, loadTemplates } from "../../lib/api";
  import { datetime, datetimeFull, list } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { ChannelInstance, McpServerView, Playbook, Secret, SecretConsumer, SecretConsumers } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { secretKindLabel } from "../labels";
  import SecretDrawer from "./SecretDrawer.svelte";

  let configured = $state(true);
  let secrets = $state<Secret[]>([]);
  let playbooks = $state<Playbook[]>([]);
  let catalog = $state<SecretConsumers | null>(null);
  let live = $state<SecretConsumer[]>([]);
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
    try {
      const [s, p, c, ch, mcp] = await Promise.all([
        api<{ configured: boolean; secrets: Secret[] }>("secrets"),
        loadTemplates<Playbook>().catch(() => [] as Playbook[]),
        api<SecretConsumers>("secrets/consumers").catch(() => null),
        api<{ channels: ChannelInstance[] }>("channels").catch(() => ({ channels: [] as ChannelInstance[] })),
        api<{ servers: McpServerView[] }>("mcp/servers").then((r) => r.servers).catch(() => [] as McpServerView[]),
      ]);
      if (seq !== loadSeq) return;
      listed = true;
      configured = s.configured;
      secrets = s.secrets;
      playbooks = p;
      catalog = c;
      const known = new Set((c?.consumers ?? []).map((consumer) => consumer.id));
      live = [
        ...ch.channels.map((channel) => ({ id: "channel:" + channel.id, type: "channel" as const, label: channel.name || channel.id, installed: true })),
        ...mcp.map((server) => ({ id: "mcp:" + server.id, type: "mcp" as const, label: server.name, installed: true })).filter((consumer) => !known.has(consumer.id)),
        // The core web search tool reads its API key as `tool:web_search` (System → Web search).
        ...[{ id: "tool:web_search", type: "tool" as const, label: t("srch.consumer"), installed: true }].filter((consumer) => !known.has(consumer.id)),
      ];
      error = "";
    } catch (err) {
      if (seq === loadSeq) error = errorText(err);
    } finally {
      if (seq === loadSeq) { loaded = true; loading = false; }
    }
  }
  void load();

  const CONSUMER_ICONS: Record<string, string> = { template: "layers", plugin: "box", tool: "zap", mcp: "plug", channel: "radio" };
  const typeLabel = (type: string) => t(type === "template" ? "vault.type.template" : type === "plugin" ? "vault.type.plugin" : type === "tool" ? "vault.type.tool" : type === "mcp" ? "vault.type.mcp" : "vault.type.channel");

  /** Display data of one saved consumer (`<type>:<id>`, or `*` for every template). */
  function consumerView(raw: string) {
    if (raw === "*") return { icon: "layers", label: t("vault.allTemplates"), title: t("vault.allTemplatesTip"), live: true };
    const id = /^(?:template|plugin|tool|mcp|channel):/.test(raw) ? raw : "template:" + raw;
    const type = id.slice(0, id.indexOf(":"));
    const found = [...(catalog?.consumers ?? []), ...live].find((consumer) => consumer.id === id);
    return {
      icon: CONSUMER_ICONS[type] ?? "layers", label: found?.label ?? id.slice(type.length + 1),
      title: typeLabel(type) + " " + id + (found || !catalog ? "" : " · " + t("vault.notRunningTip")),
      live: Boolean(found) || !catalog,
    };
  }

  async function removeSecret(secret: Secret) {
    // Name who loses access, so the operator sees what the deletion breaks.
    const users = secret.allowedConsumers.map((raw) => consumerView(raw).label);
    const body = users.length ? t("vault.deleteBodyUsed", { names: list(users) }) : t("vault.deleteBody");
    if (!(await confirmAction({ title: t("vault.deleteTitle", { name: secret.name }), body, confirmLabel: t("vault.deleteConfirm"), danger: true }))) return;
    try {
      await api("secrets/" + enc(secret.name), "DELETE");
      toast(t("vault.deleted", { name: secret.name }));
      void load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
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
                    {@const consumer = consumerView(raw)}
                    <Badge outline={!consumer.live} title={consumer.title}>
                      <Icon name={consumer.icon} size={12} />{consumer.label}{#if !consumer.live}<span class="fg-3">{t("vault.notRunning")}</span>{/if}
                    </Badge>
                  {:else}
                    <Badge tone="warn" title={t("vault.unassignedTip")}>{t("vault.unassigned")}</Badge>
                  {/each}
                </span>
              </td>
              <td class="tnum fg-2 cell-nowrap" title={datetimeFull(secret.updatedAt)}>{datetime(secret.updatedAt)}</td>
              <td class="cell-actions">
                <div class="row-actions">
                  <button class="btn ghost" type="button" disabled={!configured} aria-label={t("common.editNamed", { name: secret.name })} onclick={() => (editing = { secret })}>{t("common.edit")}</button>
                  <button class="btn ghost danger" type="button" disabled={!configured} aria-label={t("common.deleteNamed", { name: secret.name })} onclick={() => removeSecret(secret)}>{t("common.delete")}</button>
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
