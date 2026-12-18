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

  /**
   * Where the form stands. `secondFactor` belongs to the account whose password was accepted: another username goes
   * back to `credentials`. `locked` remembers the step it interrupted and returns to it when the wait is over;
   * `minutes` is the wait as it was announced once, so the ticking countdown is never read out again.
   */
  type LoginStep =
    | { s: "credentials" }
    | { s: "secondFactor"; username: string }
    | { s: "locked"; until: number; minutes: number; then: LoginStep };

  let step = $state<LoginStep>({ s: "credentials" });
  let submitting = $state(false);
  let error = $state("");
  let token = $state("");
  let username = $state("");
  let password = $state("");
  let code = $state("");
  let codeInput = $state<HTMLInputElement>();
  let now = $state(Date.now());

  /** The step whose fields are on screen: a lock shows the step it interrupted, with every field disabled. */
  const shown = $derived(step.s === "locked" ? step.then : step);
  const needsCode = $derived(shown.s === "secondFactor");
  const locked = $derived(step.s === "locked");
  const remaining = $derived(step.s === "locked" ? Math.max(0, Math.ceil((step.until - now) / 1000)) : 0);
  const ready = $derived(setupRequired ? token.trim() !== "" : username.trim() !== "" && password !== "" && (!needsCode || code.trim() !== ""));

  // While locked, a clock counts the wait down and ends the lock.
  $effect(() => {
    if (step.s !== "locked") return;
    const { until, then } = step;
    const timer = setInterval(() => {
      now = Date.now();
      if (now >= until) step = then;
    }, 1000);
    return () => clearInterval(timer);
  });

  // The second-factor field appears after the password was accepted: put the cursor there.
  $effect(() => {
    if (needsCode && codeInput) codeInput.focus();
  });

  /** The code was asked of one account: another username starts again from its password. */
  function typeUsername(event: Event & { currentTarget: HTMLInputElement }) {
    username = event.currentTarget.value;
    if (step.s === "secondFactor" && username.trim() !== step.username) {
      step = { s: "credentials" };
      code = "";
      error = "";
    }
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!ready || submitting || step.s === "locked") return;
    const from = step;
    submitting = true;
    error = "";
    try {
      const body = setupRequired
        ? { token: token.trim() }
        : { username: username.trim(), password, ...(from.s === "secondFactor" ? { code: code.trim() } : {}) };
      const data = await api<AuthState>("auth/login", "POST", body);
      token = ""; password = ""; code = "";
      onlogin(data);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const retry = Number(err.data.retryAfterSec) || 60;
        now = Date.now();
        step = { s: "locked", until: now + retry * 1000, minutes: Math.max(1, Math.ceil(retry / 60)), then: from };
      } else if (err instanceof ApiError && err.data.code === "TOTP_REQUIRED") {
        // Not a failure: the account has an authenticator, so ask for the second factor.
        step = { s: "secondFactor", username: username.trim() };
      } else {
        error = errorText(err);
        // A wrong code is typed again from scratch.
        if (err instanceof ApiError && err.data.code === "INVALID_TOTP") { code = ""; codeInput?.focus(); }
      }
    } finally {
      submitting = false;
    }
  }
</script>

<main class="login">
  <div class="login-tools"><Appearance accents={false} /></div>
  <div class="login-inner">
    <form class="login-card" onsubmit={submit}>
      <div class="brand"><Mark /><span class="brand-name">tgseek</span></div>
      {#if setupRequired}
        <div>
          <h1>{t("login.firstTitle")}</h1>
          <p class="lead">{t("login.firstLead")}</p>
        </div>
        {#if note}<Notice>{note}</Notice>{/if}
        <!-- The command is one piece: a line never ends between its two hyphens. -->
        {@const [hintLead, hintTail = ""] = t("login.tokenHint").split("{command}")}
        <Field label={t("login.tokenLabel")}>
          {#snippet hintContent()}{hintLead}<code class="nowrap">tgseek --reset-admin</code>{hintTail}{/snippet}
          <input class="input mono" type="password" name="token" autocomplete="off" bind:value={token} disabled={locked} required />
        </Field>
      {:else}
        <div>
          <h1>{t("login.title")}</h1>
          {#if needsCode}<p class="lead">{t("login.codeLead")}</p>{/if}
        </div>
        {#if note}<Notice>{note}</Notice>{/if}
        <Field label={t("login.username")}>
          <input class="input" type="text" name="username" autocomplete="username" value={username} oninput={typeUsername} disabled={locked} required />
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
      {#if step.s === "locked"}
        <!-- Only the message is a live region; the countdown ticks every second and would be read out each time. -->
        <div class="form-error">
          <span role="alert">{t("login.locked")}<span class="sr-only"> {t("login.lockedFor", { n: step.minutes })}</span></span>
          <span class="tnum" aria-hidden="true">{t("login.retryIn", { time: stopwatch(remaining) })}</span>
        </div>
      {:else if error}
        <div class="form-error"><span role="alert">{error}</span></div>
      {/if}
      <button class="btn primary" type="submit" disabled={submitting || locked || !ready}>{submitting ? t("login.verifying") : setupRequired ? t("login.continue") : t("login.submit")}</button>
    </form>
    <p class="login-foot">{setupRequired ? t("login.footFirst") : t("login.footSession")}</p>
  </div>
</main>
