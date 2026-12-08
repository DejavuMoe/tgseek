<script lang="ts">
  import Appearance from "../components/Appearance.svelte";
  import Checkbox from "../components/Checkbox.svelte";
  import CopyButton from "../components/CopyButton.svelte";
  import Field from "../components/Field.svelte";
  import Icon from "../components/Icon.svelte";
  import Mark from "../components/Mark.svelte";
  import Qr from "../components/Qr.svelte";
  import { api, errorText } from "../lib/api";
  import { t } from "../lib/i18n.svelte";
  import type { AuthState } from "../lib/types";
  import { downloadText } from "../lib/ui.svelte";

  let { ondone, oncancel }: { ondone: (state: AuthState) => void; oncancel: () => void } = $props();

  const MIN_PASSWORD_LENGTH = 10;

  let username = $state("admin");
  let password = $state("");
  let confirm = $state("");
  let totp = $state<{ secret: string; otpauthUri: string } | null>(null);
  let totpCode = $state("");
  let error = $state("");
  let busy = $state(false);
  /** Set once the account exists and recovery codes have to be shown before entering the console. */
  let finished = $state<AuthState | null>(null);
  let saved = $state(false);

  const mismatch = $derived(confirm !== "" && confirm !== password);
  const ready = $derived(
    username.trim() !== "" && password.length >= MIN_PASSWORD_LENGTH && confirm === password && (!totp || totpCode.trim() !== ""),
  );
  const step = $derived(finished ? 3 : totp ? 2 : 1);

  async function startTotp() {
    if (busy) return;
    busy = true;
    error = "";
    try {
      totp = await api<{ secret: string; otpauthUri: string }>("auth/totp/init", "POST", { username: username.trim() });
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  function skipTotp() {
    totp = null;
    totpCode = "";
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    busy = true;
    error = "";
    try {
      const state = await api<AuthState>("auth/complete-setup", "POST", {
        username: username.trim(),
        password,
        ...(totp ? { totpCode: totpCode.trim() } : {}),
      });
      password = ""; confirm = ""; totpCode = "";
      if (state.recoveryCodes?.length) finished = state;
      else ondone(state);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<main class="login">
  <div class="login-tools"><Appearance accents={false} /></div>
  <div class="login-inner wide">
    {#if finished}
      <div class="login-card">
        <div class="brand"><Mark size={32} /><span class="brand-text"><span class="brand-name">tgseek</span><span class="brand-sub">{t("brand.tagline")}</span></span></div>
        <div>
          <h1>{t("setup.recoveryTitle")}</h1>
          <p class="lead">{t("setup.recoveryLead")}</p>
        </div>
        <ul class="recovery-codes mono">
          {#each finished.recoveryCodes ?? [] as item (item)}<li>{item}</li>{/each}
        </ul>
        <div class="row wrap">
          <CopyButton value={(finished.recoveryCodes ?? []).join("\n")} label={t("setup.copyCodes")} text />
          <button class="btn ghost sm" type="button" onclick={() => downloadText("tgseek-recovery-codes.txt", (finished?.recoveryCodes ?? []).join("\n") + "\n")}>
            <Icon name="download" size={14} />{t("setup.downloadCodes")}
          </button>
        </div>
        <Checkbox bind:checked={saved} label={t("setup.recoverySaved")} />
        <button class="btn primary" type="button" disabled={!saved} onclick={() => finished && ondone(finished)}>{t("setup.enter")}</button>
      </div>
    {:else}
      <form class="login-card" onsubmit={submit}>
        <div class="brand"><Mark size={32} /><span class="brand-text"><span class="brand-name">tgseek</span><span class="brand-sub">{t("brand.tagline")}</span></span></div>
        <div>
          <h1>{t("setup.title")}</h1>
          <p class="lead">{t("setup.lead")}</p>
        </div>
        <div class="steps" aria-hidden="true">
          <span class="step" class:on={step >= 1}><span class="step-num">1</span>{t("setup.step1")}</span>
          <span class="step-sep"></span>
          <span class="step" class:on={step >= 2}><span class="step-num">2</span>{t("setup.step2")}</span>
          <span class="step-sep"></span>
          <span class="step"><span class="step-num">3</span>{t("setup.step3")}</span>
        </div>
        <Field label={t("setup.username")} hint={t("setup.usernameHint")}>
          <input class="input" type="text" name="username" autocomplete="username" maxlength="64" bind:value={username} required />
        </Field>
        <Field label={t("setup.password")} hint={t("setup.passwordHint", { n: MIN_PASSWORD_LENGTH })}>
          <input class="input" type="password" name="new-password" autocomplete="new-password" bind:value={password} required />
        </Field>
        <Field label={t("setup.confirm")}>
          <input class="input" type="password" name="confirm-password" autocomplete="new-password" bind:value={confirm} required />
        </Field>
        {#if mismatch}<p class="form-error" role="alert">{t("setup.mismatch")}</p>{/if}

        {#if totp}
          <p class="fg-2">{t("setup.totpScan")}</p>
          <div class="qr-box"><Qr value={totp.otpauthUri} /></div>
          <details class="manual">
            <summary>{t("setup.totpManual")}</summary>
            <div class="form manual-body">
              <Field label={t("setup.totpSecret")}>
                <input class="input mono" type="text" readonly value={totp.secret} />
              </Field>
              <Field label={t("setup.totpUri")} hint={t("setup.totpUriHint")}>
                <input class="input mono" type="text" readonly value={totp.otpauthUri} />
              </Field>
            </div>
          </details>
          <Field label={t("setup.totpCode")}>
            <input class="input mono" type="text" name="totp" inputmode="numeric" autocomplete="one-time-code" maxlength="7" bind:value={totpCode} required />
          </Field>
          <button class="btn ghost" type="button" onclick={skipTotp}>{t("setup.totpSkip")}</button>
        {:else}
          <button class="btn" type="button" disabled={busy} onclick={startTotp}><Icon name="qr" size={15} />{t("setup.totpEnable")}</button>
        {/if}

        {#if error}<p class="form-error" role="alert">{error}</p>{/if}
        <button class="btn primary" type="submit" disabled={busy || !ready}>{busy ? t("setup.saving") : t("setup.submit")}</button>
        <button class="btn ghost" type="button" onclick={oncancel}>{t("setup.logout")}</button>
      </form>
    {/if}
    <p class="login-foot">{t("setup.footer")}</p>
  </div>
</main>
