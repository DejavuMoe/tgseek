<script lang="ts">
  import Appearance from "../components/Appearance.svelte";
  import Field from "../components/Field.svelte";
  import Mark from "../components/Mark.svelte";
  import Notice from "../components/Notice.svelte";
  import { api, ApiError, errorText } from "../lib/api";
  import { stopwatch } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import type { AuthState } from "../lib/types";

  let { onlogin, note = "", setupRequired = false }: {
    onlogin: (state: AuthState) => void; note?: string; setupRequired?: boolean;
  } = $props();

  let token = $state("");
  let username = $state("");
  let password = $state("");
  let code = $state("");
  let needsCode = $state(false);
  let codeInput = $state<HTMLInputElement>();
  let error = $state("");
  /** Spoken once with the lock message; the visible countdown below it is not announced. */
  let lockNote = $state("");
  let busy = $state(false);
  let lockedUntil = $state(0);
  let now = $state(Date.now());

  $effect(() => {
    if (!lockedUntil) return;
    const timer = setInterval(() => {
      now = Date.now();
      if (now >= lockedUntil) { lockedUntil = 0; error = ""; lockNote = ""; }
    }, 1000);
    return () => clearInterval(timer);
  });

  // The second-factor field appears after the password was accepted: put the cursor there.
  $effect(() => {
    if (needsCode && codeInput) codeInput.focus();
  });

  const locked = $derived(lockedUntil > now);
  const remaining = $derived(Math.max(0, Math.ceil((lockedUntil - now) / 1000)));
  const ready = $derived(setupRequired ? token.trim() !== "" : username.trim() !== "" && password !== "" && (!needsCode || code.trim() !== ""));

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!ready || busy || locked) return;
    busy = true;
    error = "";
    lockNote = "";
    try {
      const body = setupRequired
        ? { token: token.trim() }
        : { username: username.trim(), password, ...(needsCode ? { code: code.trim() } : {}) };
      const data = await api<AuthState>("auth/login", "POST", body);
      token = ""; password = ""; code = "";
      onlogin(data);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const retry = Number(err.data.retryAfterSec) || 60;
        lockedUntil = Date.now() + retry * 1000;
        now = Date.now();
        error = t("login.locked");
        lockNote = t("login.lockedFor", { n: Math.max(1, Math.ceil(retry / 60)) });
      } else if (err instanceof ApiError && err.data.code === "TOTP_REQUIRED") {
        // Not a failure: the account has an authenticator, so ask for the second factor.
        needsCode = true;
      } else {
        error = errorText(err);
        // A wrong code is typed again from scratch.
        if (err instanceof ApiError && err.data.code === "INVALID_TOTP") { code = ""; codeInput?.focus(); }
      }
    } finally {
      busy = false;
    }
  }
</script>

<main class="login">
  <div class="login-tools"><Appearance accents={false} /></div>
  <div class="login-inner">
    <form class="login-card" onsubmit={submit}>
      <div class="brand"><Mark size={32} /><span class="brand-text"><span class="brand-name">tgseek</span><span class="brand-sub">{t("brand.tagline")}</span></span></div>
      {#if setupRequired}
        <div>
          <h1>{t("login.firstTitle")}</h1>
          <p class="lead">{t("login.firstLead")}</p>
        </div>
        {#if note}<Notice>{note}</Notice>{/if}
        <Field label={t("login.tokenLabel")} hint={t("login.tokenHint")}>
          <input class="input mono" type="password" name="token" autocomplete="off" bind:value={token} disabled={locked} required />
        </Field>
      {:else}
        <div>
          <h1>{t("login.title")}</h1>
          <p class="lead">{needsCode ? t("login.codeLead") : t("login.lead")}</p>
        </div>
        {#if note}<Notice>{note}</Notice>{/if}
        <Field label={t("login.username")}>
          <input class="input" type="text" name="username" autocomplete="username" bind:value={username} disabled={locked} required />
        </Field>
        <Field label={t("login.password")}>
          <input class="input" type="password" name="password" autocomplete="current-password" bind:value={password} disabled={locked} required />
        </Field>
        {#if needsCode}
          <!-- Text, not numeric: a recovery code has letters. -->
          <Field label={t("login.code")}>
            <input class="input mono" type="text" name="code" inputmode="text" autocomplete="one-time-code" autocapitalize="off" spellcheck="false"
              bind:this={codeInput} bind:value={code} disabled={locked} required />
          </Field>
        {/if}
      {/if}
      {#if error}
        <!-- Only the message is a live region; the countdown ticks every second and would be read out each time. -->
        <div class="form-error">
          <span role="alert">{error}{#if lockNote}<span class="sr-only"> {lockNote}</span>{/if}</span>
          {#if locked}<span class="tnum" aria-hidden="true">{t("login.retryIn", { time: stopwatch(remaining) })}</span>{/if}
        </div>
      {/if}
      <button class="btn primary" type="submit" disabled={busy || locked || !ready}>{busy ? t("login.verifying") : setupRequired ? t("login.continue") : t("login.submit")}</button>
    </form>
    <p class="login-foot">{setupRequired ? t("login.footFirst") : t("login.footSession")}</p>
  </div>
</main>
