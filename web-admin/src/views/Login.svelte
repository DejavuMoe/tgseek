<script lang="ts">
  import Appearance from "../components/Appearance.svelte";
  import Field from "../components/Field.svelte";
  import Mark from "../components/Mark.svelte";
  import Notice from "../components/Notice.svelte";
  import { api, ApiError, errorText } from "../lib/api";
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
  let error = $state("");
  let busy = $state(false);
  let lockedUntil = $state(0);
  let now = $state(Date.now());

  $effect(() => {
    if (!lockedUntil) return;
    const timer = setInterval(() => {
      now = Date.now();
      if (now >= lockedUntil) { lockedUntil = 0; error = ""; }
    }, 1000);
    return () => clearInterval(timer);
  });

  const locked = $derived(lockedUntil > now);
  const remaining = $derived(Math.max(0, Math.ceil((lockedUntil - now) / 1000)));
  const ready = $derived(setupRequired ? token.trim() !== "" : username.trim() !== "" && password !== "" && (!needsCode || code.trim() !== ""));

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!ready || busy || locked) return;
    busy = true;
    error = "";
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
      } else if (err instanceof ApiError && err.data.code === "TOTP_REQUIRED") {
        // Not a failure: the account has an authenticator, so ask for the second factor.
        needsCode = true;
      } else {
        error = errorText(err);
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
          <p class="lead">{t("login.lead")}</p>
        </div>
        {#if note}<Notice>{note}</Notice>{/if}
        <Field label={t("login.username")}>
          <input class="input" type="text" name="username" autocomplete="username" bind:value={username} disabled={locked} required />
        </Field>
        <Field label={t("login.password")}>
          <input class="input" type="password" name="password" autocomplete="current-password" bind:value={password} disabled={locked} required />
        </Field>
        {#if needsCode}
          <Field label={t("login.code")} hint={t("login.codeHint")}>
            <input class="input mono" type="text" name="code" inputmode="text" autocomplete="one-time-code" bind:value={code} disabled={locked} required />
          </Field>
        {/if}
      {/if}
      {#if error}
        <p class="form-error" role="alert">{error}{#if locked}<span class="tnum">{t("login.retryIn", { n: remaining })}</span>{/if}</p>
      {/if}
      <button class="btn primary" type="submit" disabled={busy || locked || !ready}>{busy ? t("login.verifying") : setupRequired ? t("login.continue") : t("login.submit")}</button>
    </form>
    <p class="login-foot">{setupRequired ? t("login.footFirst") : t("login.footSession")}</p>
  </div>
</main>
