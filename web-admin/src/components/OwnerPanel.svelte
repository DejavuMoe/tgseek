<script lang="ts">
  import { api, enc, errorText } from "../lib/api";
  import { datetime } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import type { ChannelInstance, OwnerIdentity, PairingCode } from "../lib/types";
  import { confirmAction, toast } from "../lib/ui.svelte";
  import Badge from "./Badge.svelte";
  import CopyButton from "./CopyButton.svelte";
  import Empty from "./Empty.svelte";
  import Field from "./Field.svelte";
  import Icon from "./Icon.svelte";
  import Section from "./Section.svelte";
  import Select from "./Select.svelte";

  /** Owner identities per channel instance: one-time pairing code, manual binding by user id, revoke. */
  let { owners, channels, onchange }: { owners: OwnerIdentity[]; channels: ChannelInstance[]; onchange: () => void } = $props();

  let code = $state<PairingCode | null>(null);
  let now = $state(Date.now());
  let manualOpen = $state(false);
  let instanceId = $state("");
  let userId = $state("");
  let displayName = $state("");
  let busy = $state(false);
  let pairing = $state(false);
  let error = $state("");

  const left = $derived(code ? Math.max(0, Math.ceil((code.expiresAt - now) / 1000)) : 0);
  const valid = $derived(code !== null && left > 0);
  const chosen = $derived(instanceId || channels[0]?.id || "");
  const countdown = $derived(Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0"));

  // The countdown ticks once a second and stops when the code expires.
  $effect(() => {
    const current = code;
    if (!current) return;
    const timer = setInterval(() => {
      now = Date.now();
      if (now >= current.expiresAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  });

  async function pair() {
    pairing = true;
    try {
      code = await api<PairingCode>("owners/pairing-code", "POST");
      now = Date.now();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      pairing = false;
    }
  }

  async function bind(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !userId.trim() || !chosen) return;
    busy = true;
    error = "";
    try {
      await api("owners", "POST", { instanceId: chosen, userId: userId.trim(), displayName: displayName.trim() || undefined });
      toast(t("own.bound", { id: userId.trim() }));
      userId = "";
      displayName = "";
      manualOpen = false;
      onchange();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function revoke(owner: OwnerIdentity) {
    const name = owner.displayName || owner.platformUserId;
    if (!(await confirmAction({ title: t("own.revokeTitle"), body: t("own.revokeBody", { name, instance: owner.channelInstanceId }), confirmLabel: t("own.revoke"), danger: true }))) return;
    try {
      await api("owners/" + enc(owner.channelInstanceId) + "/" + enc(owner.platformUserId), "DELETE");
      toast(t("own.revoked"));
      onchange();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }
</script>

<Section title={t("own.title")} description={t("own.desc")}>
  {#snippet actions()}
    <button class="btn sm" type="button" onclick={() => (manualOpen = !manualOpen)} disabled={channels.length === 0}><Icon name="plus" size={13} />{t("own.manual")}</button>
    <button class="btn primary sm" type="button" disabled={pairing} onclick={pair}><span class:spin={pairing}><Icon name={pairing ? "refresh" : "key"} size={13} /></span>{t("own.pair")}</button>
  {/snippet}

  {#if code}
    <!-- Screen readers hear the code once and its expiry, not every tick of the countdown. -->
    <p class="sr-only" role="status">{valid ? "/pair " + code.code : t("own.pairExpired")}</p>
    <div class="card pairing">
      <div class="card-body">
        <p class="panel-note">{t("own.pairHow")}</p>
        <div class="row">
          <code class="pairing-code" class:expired={!valid}>/pair {code.code}</code>
          {#if valid}<CopyButton value={"/pair " + code.code} text label={t("common.copy")} />{/if}
          <span class="grow"></span>
          <span class="tnum"><Badge tone={valid ? "accent" : "danger"}>{valid ? t("own.pairExpires", { time: countdown }) : t("own.pairExpired")}</Badge></span>
        </div>
        <p class="panel-note">{t("own.pairNote")}</p>
      </div>
    </div>
  {/if}

  {#if manualOpen}
    <form class="card" onsubmit={bind}>
      <div class="card-body form">
        <p class="panel-note">{t("own.manualDesc")}</p>
        <div class="form-grid three">
          <Field label={t("own.f.instance")}>
            <Select value={chosen} onchange={(next) => (instanceId = next)} label={t("own.f.instance")}
              options={channels.map((channel) => ({ value: channel.id, label: channel.name, hint: channel.id }))} />
          </Field>
          <Field label={t("own.f.userId")}><input class="input mono" bind:value={userId} autocomplete="off" spellcheck="false" maxlength="128" required /></Field>
          <Field label={t("own.f.displayName")} optional><input class="input" bind:value={displayName} maxlength="128" /></Field>
        </div>
        {#if error}<p class="form-error" role="alert">{error}</p>{/if}
      </div>
      <div class="card-footer">
        <span class="grow"></span>
        <button class="btn" type="button" onclick={() => (manualOpen = false)}>{t("common.cancel")}</button>
        <button class="btn primary" type="submit" disabled={busy || !userId.trim() || !chosen}>{t("own.bind")}</button>
      </div>
    </form>
  {/if}

  <div class="card">
    {#if owners.length === 0}
      <Empty icon="shield" title={channels.length ? t("own.empty") : t("own.noInstance")} hint={t("own.emptyHint")} />
    {:else}
      <div class="table-scroll">
        <table class="table">
          <thead><tr><th>{t("own.col.instance")}</th><th>{t("own.col.user")}</th><th>{t("own.col.name")}</th><th class="cell-nowrap">{t("own.col.via")}</th><th class="cell-nowrap">{t("own.col.created")}</th><th class="cell-actions"></th></tr></thead>
          <tbody>
            {#each owners as owner (owner.channelInstanceId + "/" + owner.platformUserId)}
              <tr>
                <td><span class="cell-title">{owner.channelInstanceId}</span><span class="cell-sub">{owner.platform}</span></td>
                <td class="mono break-anywhere">{owner.platformUserId}</td>
                <td class="break-anywhere">{owner.displayName || "—"}</td>
                <td class="cell-nowrap"><Badge>{owner.verifiedVia === "pairing_code" ? t("own.via.pairing_code") : owner.verifiedVia === "web_admin" ? t("own.via.web_admin") : owner.verifiedVia}</Badge></td>
                <td class="fg-3 cell-nowrap">{datetime(owner.createdAt)}</td>
                <td class="cell-actions"><button class="btn ghost sm danger-fg" type="button" onclick={() => revoke(owner)}>{t("own.revoke")}</button></td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </div>
</Section>
