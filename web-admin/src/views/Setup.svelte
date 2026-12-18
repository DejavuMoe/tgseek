<script lang="ts">
  import { onMount } from "svelte";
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

  let { initialUsername, ondone, oncancel }: { initialUsername?: string; ondone: (state: AuthState) => void; oncancel: () => void } = $props();

  /**
   * Where the setup stands. `authenticator` holds the key the service issued for one username (`forUser`): the entry
   * in the authenticator app carries that name, so another username goes back to `account`. `recovery` means the
   * account exists and its recovery codes are on screen for the only time: there is no way back and no cancel.
   */
  type SetupStep =
    | { s: "account" }
    | { s: "authenticator"; secret: string; uri: string; forUser: string; code: string }
    | { s: "recovery"; state: AuthState; saved: boolean };

  let step = $state<SetupStep>({ s: "account" });
  let editedUsername = $state<string>();
  let fetchedUsername = $state("");
  const username = $derived(editedUsername ?? (initialUsername || fetchedUsername));
  let password = $state("");
  let confirm = $state("");
  let confirmTouched = $state(false);
  let error = $state("");
  // Token login omits the account name. A reload already has it from auth/me.
  onMount(() => {
    if (initialUsername) return;
    api<AuthState>("auth/me").then((me) => {
      fetchedUsername = me.username || "admin";
    }).catch((err) => { error = errorText(err); });
  });
  let busy = $state(false);

  /** Shown once the second entry is complete or left, not on every keystroke. */
  const mismatch = $derived(confirm !== "" && confirm !== password && (confirmTouched || confirm.length >= password.length));
  const ready = $derived(
    username.trim() !== "" && passwordLength(password) >= MIN_ADMIN_PASSWORD_LENGTH && confirm === password && (step.s !== "authenticator" || step.code.length === 6),
  );
  // Step 3 (recovery codes) exists only with an authenticator; without one the setup has two steps.
  const labels = $derived(step.s === "account" ? [t("setup.step1"), t("setup.step2")] : [t("setup.step1"), t("setup.step2"), t("setup.step3")]);
  const position = $derived(step.s === "recovery" ? 3 : step.s === "authenticator" ? 2 : 1);
  const recoveryCodes = $derived(step.s === "recovery" ? step.state.recoveryCodes ?? [] : []);

  /** The authenticator key was issued for one username: another one starts again from the account step. */
  function typeUsername(event: Event & { currentTarget: HTMLInputElement }) {
    editedUsername = event.currentTarget.value;
    if (step.s === "authenticator" && username.trim() !== step.forUser) step = { s: "account" };
  }

  /** Keeps the six digits only, so a pasted "123 456" works. */
  function typeCode(event: Event & { currentTarget: HTMLInputElement }) {
    if (step.s !== "authenticator") return;
    step.code = event.currentTarget.value.replace(/\D/g, "").slice(0, 6);
    event.currentTarget.value = step.code;
  }

  async function startTotp() {
    if (busy || step.s !== "account") return;
    const forUser = username.trim();
    busy = true;
    error = "";
    try {
      const issued = await api<{ secret: string; otpauthUri: string }>("auth/totp/init", "POST", { username: forUser });
      // The username changed while the key was on its way: that key is for another name.
      if (step.s === "account" && username.trim() === forUser) step = { s: "authenticator", secret: issued.secret, uri: issued.otpauthUri, forUser, code: "" };
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  function skipTotp() {
    if (step.s === "authenticator") step = { s: "account" };
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!ready || busy || step.s === "recovery") return;
    const from = step;
    busy = true;
    error = "";
    try {
      const state = await api<AuthState>("auth/complete-setup", "POST", {
        username: username.trim(),
        password,
        ...(from.s === "authenticator" ? { totpCode: from.code } : {}),
        // The language chosen here becomes the default for the bot's own messages.
        locale: i18n.lang,
      });
      password = ""; confirm = "";
      if (state.recoveryCodes?.length) step = { s: "recovery", state, saved: false };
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
  <p class="sr-only">{t("setup.stepOf", { n: position, total: labels.length, label: labels[position - 1] ?? "" })}</p>
  <div class="steps" aria-hidden="true">
    {#each labels as label, index (index)}
      {#if index}<span class="step-sep"></span>{/if}
      <span class="step" class:on={position >= index + 1}><span class="step-num">{index + 1}</span>{label}</span>
    {/each}
  </div>
{/snippet}

{#snippet brand()}
  <div class="brand"><Mark /><span class="brand-name">tgseek</span></div>
{/snippet}

<main class="login">
  <div class="login-tools"><Appearance accents={false} /></div>
  <div class="login-inner wide">
    {#if step.s === "recovery"}
      <!-- The account exists: leaving now would lose the codes, so this step offers no cancel. -->
      <div class="login-card">
        {@render brand()}
        <div>
          <h1>{t("setup.recoveryTitle")}</h1>
          <p class="lead">{t("setup.recoveryLead")}</p>
        </div>
        {@render stepper()}
        <ul class="recovery-codes mono">
          {#each recoveryCodes as item (item)}<li>{item}</li>{/each}
        </ul>
        <div class="row wrap">
          <CopyButton value={recoveryCodes.join("\n")} label={t("setup.copyCodes")} text />
          <button class="btn ghost sm" type="button" onclick={() => downloadText(RECOVERY_CODES_FILE, recoveryCodes.join("\n") + "\n")}>
            <Icon name="download" size={14} />{t("setup.downloadCodes")}
          </button>
        </div>
        <Checkbox checked={step.saved} onchange={(next) => { if (step.s === "recovery") step.saved = next; }} label={t("setup.recoverySaved")} />
        <button class="btn primary" type="button" disabled={!step.saved} onclick={() => { if (step.s === "recovery") ondone(step.state); }}>{t("setup.enter")}</button>
      </div>
    {:else}
      <form class="login-card" onsubmit={submit}>
        {@render brand()}
        <div>
          <h1>{t("setup.title")}</h1>
          <p class="lead">{t("setup.lead")}</p>
        </div>
        {@render stepper()}
        <Field label={t("setup.username")} hint={t("setup.usernameHint")}>
          <input class="input" type="text" name="username" autocomplete="username" maxlength="64" value={username} oninput={typeUsername} required />
        </Field>
        <!-- The service checks the same minimum and answers WEAK_PASSWORD below it. -->
        <Field label={t("setup.password")} hint={t("setup.passwordHint", { n: MIN_ADMIN_PASSWORD_LENGTH })}>
          <input class="input" type="password" name="new-password" autocomplete="new-password" bind:value={password} required />
        </Field>
        <Field label={t("setup.confirm")} error={mismatch ? t("setup.mismatch") : ""}>
          <input class="input" type="password" name="confirm-password" autocomplete="new-password" bind:value={confirm} onblur={() => (confirmTouched = true)} required />
        </Field>

        {#if step.s === "authenticator"}
          <p class="fg-2">{t("setup.totpScan")}</p>
          <div class="qr-box"><Qr value={step.uri} /></div>
          <details class="manual">
            <summary>{t("setup.totpManual")}</summary>
            <div class="form manual-body">
              <Field label={t("setup.totpSecret")} group>
                <span class="row">
                  <input class="input mono grow" type="text" readonly aria-label={t("setup.totpSecret")} value={groupedKey(step.secret)} />
                  <CopyButton value={step.secret} />
                </span>
              </Field>
              <Field label={t("setup.totpUri")} hint={t("setup.totpUriHint")} group>
                <span class="row">
                  <input class="input mono grow" type="text" readonly aria-label={t("setup.totpUri")} value={step.uri} />
                  <CopyButton value={step.uri} />
                </span>
              </Field>
            </div>
          </details>
          <Field label={t("setup.totpCode")}>
            <input class="input mono" type="text" name="totp" inputmode="numeric" autocomplete="one-time-code" value={step.code} oninput={typeCode} required />
          </Field>
          <button class="btn ghost" type="button" onclick={skipTotp}>{t("setup.totpSkip")}</button>
        {:else}
          <button class="btn" type="button" disabled={busy} onclick={startTotp}><Icon name="qr" size={16} />{t("setup.totpEnable")}</button>
        {/if}

        {#if error}<p class="form-error" role="alert">{error}</p>{/if}
        <button class="btn primary" type="submit" disabled={busy || !ready}>{busy ? t("setup.saving") : t("setup.submit")}</button>
        <button class="btn ghost" type="button" onclick={oncancel}>{t("setup.logout")}</button>
      </form>
    {/if}
    <p class="login-foot">{t("setup.footer")}</p>
  </div>
</main>
