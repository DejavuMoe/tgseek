<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import CopyButton from "../../components/CopyButton.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Qr from "../../components/Qr.svelte";
  import Section from "../../components/Section.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { AuthState } from "../../lib/types";
  import { downloadText, toast } from "../../lib/ui.svelte";

  /** The admin account: password and the optional authenticator (TOTP). */
  let me = $state<AuthState | null>(null);
  let error = $state("");
  let busy = $state(false);

  let currentPassword = $state("");
  let newPassword = $state("");
  let confirm = $state("");

  let pending = $state<{ secret: string; otpauthUri: string } | null>(null);
  let code = $state("");
  let recoveryCodes = $state<string[]>([]);
  let disabling = $state(false);
  let disablePassword = $state("");

  async function load() {
    try {
      me = await api<AuthState>("auth/me");
    } catch (err) {
      error = errorText(err);
    }
  }
  load();

  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await action();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  const changePassword = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      await api("auth/password", "POST", { currentPassword, newPassword });
      currentPassword = ""; newPassword = ""; confirm = "";
      toast(t("acct.passwordChanged"));
    });
  };

  const startTotp = () => run(async () => {
    pending = await api<{ secret: string; otpauthUri: string }>("auth/totp/init", "POST", {});
    code = "";
  });

  const enableTotp = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      const data = await api<{ recoveryCodes: string[] }>("auth/totp/enable", "POST", { code: code.trim() });
      recoveryCodes = data.recoveryCodes;
      pending = null;
      code = "";
      await load();
    });
  };

  const disableTotp = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      await api("auth/totp/disable", "POST", { password: disablePassword, code: code.trim() });
      disabling = false;
      disablePassword = ""; code = "";
      recoveryCodes = [];
      toast(t("acct.disabledToast"));
      await load();
    });
  };
</script>

<Section title={t("acct.title")} description={t("acct.desc")}>
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  {#if recoveryCodes.length}
    <Notice tone="warn">
      <span><strong>{t("acct.recoveryTitle")}</strong>{t("acct.recoveryBody")}</span>
      <ul class="recovery-codes mono">{#each recoveryCodes as item (item)}<li>{item}</li>{/each}</ul>
      <span class="row">
        <CopyButton value={recoveryCodes.join("\n")} label={t("common.copy")} text />
        <button class="btn sm" type="button" onclick={() => downloadText(t("acct.recoveryFile"), recoveryCodes.join("\n") + "\n")}>{t("common.download")}</button>
      </span>
    </Notice>
  {/if}
  <div class="card">
    <dl class="kv">
      <dt>{t("acct.username")}</dt><dd class="mono">{me?.username ?? "…"}</dd>
      <dt>{t("acct.totp")}</dt>
      <dd>
        {#if me?.totpEnabled}
          <Badge tone="ok" dot>{t("acct.totpOn")}</Badge><span class="fg-3">{t("acct.codesLeft", { n: me.recoveryCodesLeft ?? 0 })}</span>
          {#if !disabling}<button class="btn sm" type="button" onclick={() => { disabling = true; code = ""; }}>{t("acct.disable")}</button>{/if}
        {:else}
          <Badge dot>{t("acct.totpOff")}</Badge>
          {#if !pending}<button class="btn sm" type="button" disabled={busy || !me} onclick={startTotp}>{t("acct.enable")}</button>{/if}
        {/if}
      </dd>
    </dl>
    {#if pending}
      <form class="card-body form" onsubmit={enableTotp}>
        <Notice><span><strong>{t("acct.scanTitle")}</strong> {t("acct.scanHint")}</span></Notice>
        <div class="totp-setup">
          <div class="totp-qr"><Qr value={pending.otpauthUri} /></div>
          <div class="form grow">
            <Field label={t("acct.secret")}><input class="input mono" type="text" readonly value={pending.secret} /></Field>
            <Field label={t("acct.uri")}><input class="input mono" type="text" readonly value={pending.otpauthUri} /></Field>
            <Field label={t("acct.code")}><input class="input mono" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="7" bind:value={code} required /></Field>
          </div>
        </div>
        <div class="row">
          <button class="btn primary" type="submit" disabled={busy || !code.trim()}>{t("acct.confirmEnable")}</button>
          <button class="btn ghost" type="button" onclick={() => (pending = null)}>{t("common.cancel")}</button>
        </div>
      </form>
    {/if}
    {#if disabling}
      <form class="card-body form" onsubmit={disableTotp}>
        <div class="form-grid">
          <Field label={t("acct.currentPassword")}><input class="input" type="password" autocomplete="current-password" bind:value={disablePassword} required /></Field>
          <Field label={t("acct.codeOrRecovery")}><input class="input mono" type="text" autocomplete="one-time-code" bind:value={code} required /></Field>
        </div>
        <div class="row">
          <button class="btn danger" type="submit" disabled={busy || !disablePassword || !code.trim()}>{t("acct.disableAction")}</button>
          <button class="btn ghost" type="button" onclick={() => (disabling = false)}>{t("common.cancel")}</button>
        </div>
      </form>
    {/if}
    <form onsubmit={changePassword}>
      <div class="card-body form">
        <div class="form-grid three">
          <Field label={t("acct.currentPassword")}><input class="input" type="password" autocomplete="current-password" bind:value={currentPassword} required /></Field>
          <Field label={t("acct.newPassword")} hint={t("acct.passwordHint")}><input class="input" type="password" autocomplete="new-password" minlength="10" bind:value={newPassword} required /></Field>
          <Field label={t("acct.confirmPassword")}><input class="input" type="password" autocomplete="new-password" bind:value={confirm} required /></Field>
        </div>
      </div>
      <div class="card-footer">
        {#if confirm && confirm !== newPassword}<span class="danger-fg">{t("acct.mismatch")}</span>{/if}
        <span class="grow"></span>
        <button class="btn primary" type="submit" disabled={busy || !currentPassword || newPassword.length < 10 || confirm !== newPassword}>{t("acct.changePassword")}</button>
      </div>
    </form>
  </div>
</Section>
