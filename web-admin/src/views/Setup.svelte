<script lang="ts">
  import Appearance from "../components/Appearance.svelte";
  import Checkbox from "../components/Checkbox.svelte";
  import CopyButton from "../components/CopyButton.svelte";
  import Field from "../components/Field.svelte";
  import Icon from "../components/Icon.svelte";
  import Mark from "../components/Mark.svelte";
  import Qr from "../components/Qr.svelte";
  import { api, ApiError, errorText } from "../lib/api";
  import { i18n, t } from "../lib/i18n.svelte";
  import type { AuthState } from "../lib/types";
  import { downloadText } from "../lib/ui.svelte";
  import { groupedKey, MIN_ADMIN_PASSWORD_LENGTH, passwordLength, RECOVERY_CODES_FILE } from "./labels";

  let { ondone, oncancel }: { ondone: (state: AuthState) => void; oncancel: () => void } = $props();

  let username = $state("admin");
  let password = $state("");
  let confirm = $state("");
  let confirmTouched = $state(false);
  let totp = $state<{ secret: string; otpauthUri: string } | null>(null);
  let totpCode = $state("");
  let error = $state("");
  let busy = $state(false);
  /** Set once the account exists and recovery codes have to be shown before entering the console. */
  let finished = $state<AuthState | null>(null);
  let saved = $state(false);

  /** Shown once the second entry is complete or left, not on every keystroke. */
  const mismatch = $derived(confirm !== "" && confirm !== password && (confirmTouched || confirm.length >= password.length));
  const ready = $derived(
    username.trim() !== "" && passwordLength(password) >= MIN_ADMIN_PASSWORD_LENGTH && confirm === password && (!totp || totpCode.length === 6),
  );
  // Step 3 (recovery codes) exists only with an authenticator; without one the setup has two steps.
  const steps = $derived(totp || finished ? [t("setup.step1"), t("setup.step2"), t("setup.step3")] : [t("setup.step1"), t("setup.step2")]);
  const step = $derived(finished ? 3 : totp ? 2 : 1);

  /** Keeps the six digits only, so a pasted "123 456" works. */
  function typeCode(event: Event & { currentTarget: HTMLInputElement }) {
    totpCode = event.currentTarget.value.replace(/\D/g, "").slice(0, 6);
    event.currentTarget.value = totpCode;
  }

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
        // The language chosen here becomes the default for the bot's own messages.
        locale: i18n.lang,
      });
      password = ""; confirm = ""; totpCode = "";
      if (state.recoveryCodes?.length) finished = state;
      else ondone(state);
    } catch (err) {
      error = errorText(err);
      // The offered key expired (15 minutes): drop it so "turn on" fetches a fresh one.
      if (err instanceof ApiError && err.data.code === "TOTP_NOT_INITIALISED") skipTotp();
    } finally {
      busy = false;
    }
  }
</script>

{#snippet stepper()}
  <!-- The visual steps are hidden from screen readers; the sentence before them says the same. -->
  <p class="sr-only">{t("setup.stepOf", { n: step, total: steps.length, label: steps[step - 1] ?? "" })}</p>
  <div class="steps" aria-hidden="true">
    {#each steps as label, index (index)}
      {#if index}<span class="step-sep"></span>{/if}
      <span class="step" class:on={step >= index + 1}><span class="step-num">{index + 1}</span>{label}</span>
    {/each}
  </div>
{/snippet}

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
        {@render stepper()}
        <ul class="recovery-codes mono">
          {#each finished.recoveryCodes ?? [] as item (item)}<li>{item}</li>{/each}
        </ul>
        <div class="row wrap">
          <CopyButton value={(finished.recoveryCodes ?? []).join("\n")} label={t("setup.copyCodes")} text />
          <button class="btn ghost sm" type="button" onclick={() => downloadText(RECOVERY_CODES_FILE, (finished?.recoveryCodes ?? []).join("\n") + "\n")}>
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
        {@render stepper()}
        <!-- The authenticator entry carries the username, so it is fixed once the QR code exists. -->
        <Field label={t("setup.username")} hint={totp ? t("setup.usernameLocked") : t("setup.usernameHint")}>
          <input class="input" type="text" name="username" autocomplete="username" maxlength="64" readonly={totp !== null} bind:value={username} required />
        </Field>
        <!-- The service checks the same minimum and answers WEAK_PASSWORD below it. -->
        <Field label={t("setup.password")} hint={t("setup.passwordHint", { n: MIN_ADMIN_PASSWORD_LENGTH })}>
          <input class="input" type="password" name="new-password" autocomplete="new-password" bind:value={password} required />
        </Field>
        <Field label={t("setup.confirm")} error={mismatch ? t("setup.mismatch") : ""}>
          <input class="input" type="password" name="confirm-password" autocomplete="new-password" bind:value={confirm} onblur={() => (confirmTouched = true)} required />
        </Field>

        {#if totp}
          <p class="fg-2">{t("setup.totpScan")}</p>
          <div class="qr-box"><Qr value={totp.otpauthUri} /></div>
          <details class="manual">
            <summary>{t("setup.totpManual")}</summary>
            <div class="form manual-body">
              <Field label={t("setup.totpSecret")} group>
                <span class="row">
                  <input class="input mono grow" type="text" readonly aria-label={t("setup.totpSecret")} value={groupedKey(totp.secret)} />
                  <CopyButton value={totp.secret} />
                </span>
              </Field>
              <Field label={t("setup.totpUri")} hint={t("setup.totpUriHint")} group>
                <span class="row">
                  <input class="input mono grow" type="text" readonly aria-label={t("setup.totpUri")} value={totp.otpauthUri} />
                  <CopyButton value={totp.otpauthUri} />
                </span>
              </Field>
            </div>
          </details>
          <Field label={t("setup.totpCode")}>
            <input class="input mono" type="text" name="totp" inputmode="numeric" autocomplete="one-time-code" value={totpCode} oninput={typeCode} required />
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
