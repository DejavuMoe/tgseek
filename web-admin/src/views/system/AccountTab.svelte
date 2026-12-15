<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import CopyButton from "../../components/CopyButton.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Qr from "../../components/Qr.svelte";
  import Section from "../../components/Section.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { AuthState } from "../../lib/types";
  import { downloadText, markUnsaved, toast } from "../../lib/ui.svelte";
  import { groupedKey, MIN_ADMIN_PASSWORD_LENGTH, passwordLength, RECOVERY_CODES_FILE } from "../labels";

  /** At or below this many recovery codes the tab suggests getting a new set. */
  const LOW_CODES = 2;

  /** The admin account: password and the optional authenticator (TOTP). */
  let me = $state<AuthState | null>(null);
  let error = $state("");
  let busy = $state(false);

  let currentPassword = $state("");
  let newPassword = $state("");
  let confirm = $state("");
  let confirmTouched = $state(false);

  let pending = $state<{ secret: string; otpauthUri: string } | null>(null);
  let code = $state("");
  let recoveryCodes = $state<string[]>([]);
  let codesSaved = $state(false);
  let disabling = $state(false);
  let disablePassword = $state("");

  const tooShort = $derived(passwordLength(newPassword) < MIN_ADMIN_PASSWORD_LENGTH);
  /** Shown once the second entry is complete or left, not on every keystroke. */
  const mismatch = $derived(confirm !== "" && confirm !== newPassword && (confirmTouched || confirm.length >= newPassword.length));
  const codesLeft = $derived(me?.recoveryCodesLeft ?? 0);
  // Typed passwords, a half-finished authenticator setup and recovery codes not yet confirmed as saved.
  const unsaved = $derived(
    currentPassword !== "" || newPassword !== "" || confirm !== "" || pending !== null || recoveryCodes.length > 0 ||
    (disabling && (disablePassword !== "" || code !== "")),
  );

  $effect(() => {
    markUnsaved("system-account", unsaved);
    return () => markUnsaved("system-account", false);
  });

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
    if (tooShort || confirm !== newPassword) return;
    return run(async () => {
      await api("auth/password", "POST", { currentPassword, newPassword });
      currentPassword = ""; newPassword = ""; confirm = ""; confirmTouched = false;
      toast(t("acct.passwordChanged"));
    });
  };

  const startTotp = () => run(async () => {
    pending = await api<{ secret: string; otpauthUri: string }>("auth/totp/init", "POST", {});
    code = "";
  });

  function cancelTotp() {
    pending = null;
    code = "";
  }

  const enableTotp = (event?: SubmitEvent) => {
    event?.preventDefault();
    if (code.length !== 6) return;
    return run(async () => {
      const data = await api<{ recoveryCodes: string[] }>("auth/totp/enable", "POST", { code });
      recoveryCodes = data.recoveryCodes;
      codesSaved = false;
      pending = null;
      code = "";
      await load();
    });
  };

  /** Keeps the six digits only (pasted "123 456" works) and confirms on the sixth. */
  function typeCode(event: Event & { currentTarget: HTMLInputElement }) {
    const clean = event.currentTarget.value.replace(/\D/g, "").slice(0, 6);
    event.currentTarget.value = clean;
    code = clean;
    if (clean.length === 6 && !busy) void enableTotp();
  }

  function finishRecovery() {
    recoveryCodes = [];
    codesSaved = false;
    toast(t("acct.enabledToast"));
  }

  function cancelDisable() {
    disabling = false;
    disablePassword = "";
    code = "";
  }

  const disableTotp = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      await api("auth/totp/disable", "POST", { password: disablePassword, code: code.trim() });
      cancelDisable();
      recoveryCodes = [];
      toast(t("acct.disabledToast"));
      await load();
    });
  };
</script>

<Section title={t("acct.title")} description={t("acct.desc")}>
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  {#if recoveryCodes.length}
    <!-- Shown once: it stays until the operator confirms the codes are stored (leaving first asks). -->
    <Notice tone="warn">
      <span><strong>{t("acct.recoveryTitle")}</strong> {t("acct.recoveryBody")}</span>
      <ul class="recovery-codes mono">{#each recoveryCodes as item (item)}<li>{item}</li>{/each}</ul>
      <span class="row wrap">
        <CopyButton value={recoveryCodes.join("\n")} label={t("setup.copyCodes")} text />
        <button class="btn ghost sm" type="button" onclick={() => downloadText(RECOVERY_CODES_FILE, recoveryCodes.join("\n") + "\n")}>
          <Icon name="download" size={14} />{t("setup.downloadCodes")}
        </button>
      </span>
      <Checkbox bind:checked={codesSaved} label={t("setup.recoverySaved")} />
      <span><button class="btn primary sm" type="button" disabled={!codesSaved} onclick={finishRecovery}>{t("acct.recoveryDone")}</button></span>
    </Notice>
  {/if}
  {#if me?.totpEnabled && codesLeft <= LOW_CODES && !recoveryCodes.length}<Notice tone="warn">{t("acct.codesLow")}</Notice>{/if}
  <div class="card">
    <dl class="kv">
      <dt>{t("acct.username")}</dt><dd class="mono">{me?.username ?? "…"}</dd>
      <dt>{t("acct.totp")}</dt>
      <dd>
        {#if me?.totpEnabled}
          <Badge tone="ok" dot>{t("acct.totpOn")}</Badge><span class={codesLeft <= LOW_CODES ? "warn-fg" : "fg-3"}>{t("acct.codesLeft", { n: codesLeft })}</span>
          {#if !disabling}<button class="btn sm" type="button" disabled={busy} onclick={() => { disabling = true; code = ""; }}>{t("acct.disable")}</button>{/if}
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
            <Field label={t("acct.secret")} group>
              <span class="row">
                <input class="input mono grow" type="text" readonly aria-label={t("acct.secret")} value={groupedKey(pending.secret)} />
                <CopyButton value={pending.secret} />
              </span>
            </Field>
            <Field label={t("acct.uri")} group>
              <span class="row">
                <input class="input mono grow" type="text" readonly aria-label={t("acct.uri")} value={pending.otpauthUri} />
                <CopyButton value={pending.otpauthUri} />
              </span>
            </Field>
            <Field label={t("acct.code")}>
              <input class="input mono" type="text" inputmode="numeric" autocomplete="one-time-code" value={code} oninput={typeCode} required />
            </Field>
          </div>
        </div>
        <div class="row">
          <button class="btn primary" type="submit" disabled={busy || code.length !== 6}>{t("acct.confirmEnable")}</button>
          <button class="btn ghost" type="button" disabled={busy} onclick={cancelTotp}>{t("common.cancel")}</button>
        </div>
      </form>
    {/if}
    {#if disabling}
      <form class="card-body form" onsubmit={disableTotp}>
        <div class="form-grid">
          <Field label={t("acct.currentPassword")}><input class="input" type="password" autocomplete="current-password" bind:value={disablePassword} required /></Field>
          <Field label={t("acct.codeOrRecovery")}><input class="input mono" type="text" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" bind:value={code} required /></Field>
        </div>
        <div class="row">
          <button class="btn danger" type="submit" disabled={busy || !disablePassword || !code.trim()}>{t("acct.disableAction")}</button>
          <button class="btn ghost" type="button" disabled={busy} onclick={cancelDisable}>{t("common.cancel")}</button>
        </div>
      </form>
    {/if}
    <form onsubmit={changePassword}>
      <!-- Lets password managers store the new password under this account. -->
      <input type="text" name="username" autocomplete="username" value={me?.username ?? ""} readonly hidden />
      <div class="card-body form">
        <span class="form-section-title">{t("acct.changePassword")}</span>
        <div class="form-grid three">
          <Field label={t("acct.currentPassword")}><input class="input" type="password" autocomplete="current-password" bind:value={currentPassword} required /></Field>
          <!-- The service checks the same minimum and answers WEAK_PASSWORD below it. -->
          <Field label={t("acct.newPassword")} hint={t("acct.passwordHint", { n: MIN_ADMIN_PASSWORD_LENGTH })}>
            <input class="input" type="password" autocomplete="new-password" bind:value={newPassword} required />
          </Field>
          <Field label={t("acct.confirmPassword")} error={mismatch ? t("acct.mismatch") : ""}>
            <input class="input" type="password" autocomplete="new-password" bind:value={confirm} onblur={() => (confirmTouched = true)} required />
          </Field>
        </div>
      </div>
      <div class="card-footer">
        <span class="grow"></span>
        <button class="btn primary" type="submit" disabled={busy || !currentPassword || tooShort || confirm !== newPassword}>{t("acct.changePassword")}</button>
      </div>
    </form>
  </div>
</Section>
