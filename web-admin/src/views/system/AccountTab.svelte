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
  import { authenticatorFor, authenticatorReducer, beginForm, formIdle, formSaving, type Authenticator, type AuthenticatorEvent, type FormStatus } from "../../lib/authenticator";
  import { t } from "../../lib/i18n.svelte";
  import type { AuthState, RuntimeSettingsValues } from "../../lib/types";
  import { downloadText, markUnsaved, toast } from "../../lib/ui.svelte";
  import { groupedKey, MIN_ADMIN_PASSWORD_LENGTH, passwordLength, RECOVERY_CODES_FILE } from "../labels";

  /** At or below this many recovery codes the tab suggests getting a new set. */
  const LOW_CODES = 2;
  /** The same rule and cap as the `adminHosts` setting on the service. */
  const HOST_NAME = /^(?=.{1,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
  const MAX_HOSTS = 20;
  /** An IP address and `localhost` always reach the console. */
  function hostAlwaysAllowed(name: string): boolean {
    const host = name.toLowerCase();
    return host === "localhost" || host.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
  }

  /** The admin account: password and the optional authenticator (TOTP). */
  let me = $state<AuthState | null>(null);
  type FormName = "password" | "authenticator" | "recovery" | "hosts";
  const forms = $state<Record<FormName, FormStatus>>({
    password: formIdle, authenticator: formIdle, recovery: formIdle, hosts: formIdle,
  });
  let auth = $state<Authenticator>(authenticatorFor(false));
  const authBusy = $derived(formSaving(forms.authenticator));

  function dispatch(event: AuthenticatorEvent) {
    auth = authenticatorReducer(auth, event);
    if (!authBusy) forms.authenticator = formIdle;
  }

  let currentPassword = $state("");
  let newPassword = $state("");
  let confirm = $state("");
  let confirmTouched = $state(false);

  /** Host names the console answers to (`adminHosts`): the saved list and the text being edited, one per line. */
  let savedHosts = $state<string[] | null>(null);
  let hostsText = $state("");
  const hostList = $derived(hostsText.split(/\s+/).map((item) => item.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean));
  const badHost = $derived(hostList.find((item) => !HOST_NAME.test(item)) ?? "");
  const hostsChanged = $derived(savedHosts !== null && hostList.join("\n") !== savedHosts.join("\n"));
  /** The name this page was opened with would be refused after saving (an address and localhost always pass). */
  const hostLeftOut = $derived(hostList.length > 0 && !hostAlwaysAllowed(location.hostname) && !hostList.includes(location.hostname.toLowerCase()));

  const tooShort = $derived(passwordLength(newPassword) < MIN_ADMIN_PASSWORD_LENGTH);
  /** Shown once the second entry is complete or left, not on every keystroke. */
  const mismatch = $derived(confirm !== "" && confirm !== newPassword && (confirmTouched || confirm.length >= newPassword.length));
  const codesLeft = $derived(me?.recoveryCodesLeft ?? 0);
  // Typed passwords, a half-finished authenticator setup and recovery codes not yet confirmed as saved.
  const unsaved = $derived(
    currentPassword !== "" || newPassword !== "" || confirm !== "" || auth.s === "enrolling" || auth.s === "recovery" || hostsChanged ||
    (auth.s === "disabling" && (auth.password !== "" || auth.code !== "")),
  );

  $effect(() => {
    markUnsaved("system-account", unsaved);
    return () => markUnsaved("system-account", false);
  });

  void run("authenticator", async () => {
    me = await api<AuthState>("auth/me");
    auth = authenticatorFor(!!me.totpEnabled);
  });

  function takeHosts(values: RuntimeSettingsValues) {
    savedHosts = values.adminHosts ?? [];
    hostsText = savedHosts.join("\n");
  }

  void run("hosts", async () => {
    takeHosts((await api<{ settings: RuntimeSettingsValues }>("settings")).settings);
  });

  const saveHosts = (event: SubmitEvent) => {
    event.preventDefault();
    if (!hostsChanged || badHost || hostList.length > MAX_HOSTS) return;
    return run("hosts", async () => {
      takeHosts((await api<{ settings: RuntimeSettingsValues }>("settings", "PUT", { adminHosts: [...new Set(hostList)] })).settings);
      toast(t("acct.hosts.saved"));
    });
  };

  async function run(name: FormName, action: () => Promise<void>) {
    const next = beginForm(forms[name]);
    if (!next) return;
    forms[name] = next;
    try {
      await action();
      forms[name] = formIdle;
    } catch (err) {
      const message = errorText(err);
      if (name === "authenticator") dispatch({ type: "failed", message });
      forms[name] = { s: "error", message };
    }
  }

  const changePassword = (event: SubmitEvent) => {
    event.preventDefault();
    if (tooShort || confirm !== newPassword) return;
    return run("password", async () => {
      await api("auth/password", "POST", { currentPassword, newPassword });
      currentPassword = ""; newPassword = ""; confirm = ""; confirmTouched = false;
      toast(t("acct.passwordChanged"));
    });
  };

  const startTotp = () => run("authenticator", async () => {
    const { secret, otpauthUri } = await api<{ secret: string; otpauthUri: string }>("auth/totp/init", "POST", {});
    dispatch({ type: "begin", secret, uri: otpauthUri });
  });

  const enableTotp = (event?: SubmitEvent) => {
    event?.preventDefault();
    if (auth.s !== "enrolling" || auth.code.length !== 6) return;
    const { code } = auth;
    return run("authenticator", async () => {
      dispatch({ type: "submit" });
      const data = await api<{ recoveryCodes: string[] }>("auth/totp/enable", "POST", { code });
      dispatch({ type: "enabled", codes: data.recoveryCodes });
      if (me) me.recoveryCodesLeft = data.recoveryCodes.length;
    });
  };

  /** Keeps the six digits only (pasted "123 456" works) and confirms on the sixth. */
  function typeCode(event: Event & { currentTarget: HTMLInputElement }) {
    const clean = event.currentTarget.value.replace(/\D/g, "").slice(0, 6);
    event.currentTarget.value = clean;
    dispatch({ type: "editCode", code: clean });
    if (clean.length === 6) void enableTotp();
  }

  function downloadCodes() {
    if (auth.s !== "recovery") return;
    const { codes } = auth;
    void run("recovery", async () => downloadText(RECOVERY_CODES_FILE, codes.join("\n") + "\n"));
  }

  function finishRecovery() {
    if (auth.s !== "recovery" || !auth.saved || formSaving(forms.recovery)) return;
    dispatch({ type: "finish" });
    forms.recovery = formIdle;
    toast(t("acct.enabledToast"));
  }

  const disableTotp = (event: SubmitEvent) => {
    event.preventDefault();
    if (auth.s !== "disabling" || !auth.password || !auth.code.trim()) return;
    const { password, code } = auth;
    return run("authenticator", async () => {
      dispatch({ type: "submit" });
      await api("auth/totp/disable", "POST", { password, code: code.trim() });
      dispatch({ type: "disabled" });
      toast(t("acct.disabledToast"));
    });
  };
</script>

{#snippet failure(status: FormStatus)}
  {#if status.s === "error"}<Notice tone="danger">{status.message}</Notice>{/if}
{/snippet}

<Section title={t("acct.title")} description={t("acct.desc")}>
  {#if auth.s === "recovery"}
    {@render failure(forms.recovery)}
    <!-- Shown once: it stays until the operator confirms the codes are stored (leaving first asks). -->
    <Notice tone="warn">
      <span><strong>{t("acct.recoveryTitle")}</strong> {t("acct.recoveryBody")}</span>
      <ul class="recovery-codes mono">{#each auth.codes as item (item)}<li>{item}</li>{/each}</ul>
      <span class="row wrap">
        <CopyButton value={auth.codes.join("\n")} label={t("setup.copyCodes")} text />
        <button class="btn ghost sm" type="button" disabled={formSaving(forms.recovery)} onclick={downloadCodes}>
          <Icon name="download" size={14} />{t("setup.downloadCodes")}
        </button>
      </span>
      <Checkbox checked={auth.saved} onchange={(saved) => dispatch({ type: "codesSaved", saved })} label={t("setup.recoverySaved")} />
      <span><button class="btn primary sm" type="button" disabled={!auth.saved || formSaving(forms.recovery)} onclick={finishRecovery}>{t("acct.recoveryDone")}</button></span>
    </Notice>
  {/if}
  {#if auth.s === "on" && codesLeft <= LOW_CODES}<Notice tone="warn">{t("acct.codesLow")}</Notice>{/if}
  <div class="card">
    <dl class="kv">
      <dt>{t("acct.username")}</dt><dd class="mono">{me?.username ?? "…"}</dd>
      <dt>{t("acct.totp")}</dt>
      <dd>
        {#if !me}
          <span class="fg-2">{authBusy ? t("common.loading") : "—"}</span>
        {:else if auth.s === "on" || auth.s === "disabling" || auth.s === "recovery"}
          <Badge tone="ok" dot>{t("acct.totpOn")}</Badge><span class={codesLeft <= LOW_CODES ? "warn-fg" : "fg-2"}>{t("acct.codesLeft", { n: codesLeft })}</span>
          {#if auth.s === "on"}<button class="btn sm" type="button" disabled={authBusy} onclick={() => dispatch({ type: "startDisable" })}>{t("acct.disable")}</button>{/if}
        {:else}
          <Badge dot>{t("acct.totpOff")}</Badge>
          {#if auth.s === "off"}<button class="btn sm" type="button" disabled={authBusy} onclick={startTotp}>{t("acct.enable")}</button>{/if}
        {/if}
      </dd>
    </dl>
    {@render failure(forms.authenticator)}
    {#if auth.s === "enrolling"}
      <form class="card-body form" onsubmit={enableTotp}>
        <Notice><span><strong>{t("acct.scanTitle")}</strong> {t("acct.scanHint")}</span></Notice>
        <div class="totp-setup">
          <div class="totp-qr"><Qr value={auth.uri} /></div>
          <div class="form grow">
            <Field label={t("acct.secret")} group>
              <span class="row">
                <input class="input mono grow" type="text" readonly aria-label={t("acct.secret")} value={groupedKey(auth.secret)} />
                <CopyButton value={auth.secret} />
              </span>
            </Field>
            <Field label={t("acct.uri")} group>
              <span class="row">
                <input class="input mono grow" type="text" readonly aria-label={t("acct.uri")} value={auth.uri} />
                <CopyButton value={auth.uri} />
              </span>
            </Field>
            <Field label={t("acct.code")}>
              <input class="input mono" type="text" inputmode="numeric" autocomplete="one-time-code" value={auth.code} disabled={authBusy} oninput={typeCode} required />
            </Field>
          </div>
        </div>
        <div class="row">
          <button class="btn primary" type="submit" disabled={authBusy || auth.code.length !== 6}>{t("acct.confirmEnable")}</button>
          <button class="btn ghost" type="button" disabled={authBusy} onclick={() => dispatch({ type: "cancel" })}>{t("common.cancel")}</button>
        </div>
      </form>
    {/if}
    {#if auth.s === "disabling"}
      <form class="card-body form" onsubmit={disableTotp}>
        <div class="form-grid">
          <Field label={t("acct.currentPassword")}><input class="input" type="password" autocomplete="current-password" value={auth.password} disabled={authBusy} oninput={(e) => dispatch({ type: "editPassword", password: e.currentTarget.value })} required /></Field>
          <Field label={t("acct.codeOrRecovery")}><input class="input mono" type="text" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" value={auth.code} disabled={authBusy} oninput={(e) => dispatch({ type: "editCode", code: e.currentTarget.value })} required /></Field>
        </div>
        <div class="row">
          <button class="btn danger" type="submit" disabled={authBusy || !auth.password || !auth.code.trim()}>{t("acct.disableAction")}</button>
          <button class="btn ghost" type="button" disabled={authBusy} onclick={() => dispatch({ type: "cancel" })}>{t("common.cancel")}</button>
        </div>
      </form>
    {/if}
    <form onsubmit={changePassword}>
      {@render failure(forms.password)}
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
        <button class="btn primary" type="submit" disabled={formSaving(forms.password) || !currentPassword || tooShort || confirm !== newPassword}>{t("acct.changePassword")}</button>
      </div>
    </form>
  </div>
  <form class="card" onsubmit={saveHosts}>
    {@render failure(forms.hosts)}
    <div class="card-body form">
      <span class="form-section-title">{t("acct.hosts.title")}</span>
      <span class="field-hint">{t("acct.hosts.desc")}</span>
      <Field label={t("acct.hosts.label")} optional hint={t("acct.hosts.hint", { n: MAX_HOSTS })}
        error={badHost ? t("acct.hosts.bad", { host: badHost }) : hostList.length > MAX_HOSTS ? t("acct.hosts.tooMany", { n: MAX_HOSTS }) : ""}>
        <textarea class="textarea mono" rows="3" spellcheck="false" autocapitalize="off" placeholder="tgseek.example.com" bind:value={hostsText} disabled={savedHosts === null || formSaving(forms.hosts)}></textarea>
      </Field>
      {#if hostLeftOut}<Notice tone="warn">{t("acct.hosts.leftOut", { host: location.hostname })}</Notice>{/if}
    </div>
    <div class="card-footer">
      <span class="grow"></span>
      <button class="btn primary" type="submit" disabled={formSaving(forms.hosts) || !hostsChanged || Boolean(badHost) || hostList.length > MAX_HOSTS}>{t("acct.hosts.save")}</button>
    </div>
  </form>
</Section>
