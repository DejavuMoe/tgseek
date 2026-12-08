<script lang="ts">
  import Field from "../components/Field.svelte";
  import Mark from "../components/Mark.svelte";
  import Notice from "../components/Notice.svelte";
  import { api, ApiError, errorText } from "../lib/api";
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
        error = "尝试次数过多，已暂时锁定。";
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
  <div class="login-inner">
    <form class="login-card" onsubmit={submit}>
      <div class="brand"><Mark size={26} /><span class="brand-name">tgseek</span></div>
      {#if setupRequired}
        <div>
          <h1>首次设置</h1>
          <p class="lead">输入首次启动时日志里打印的 <code>ADMIN_AUTH_TOKEN</code>。它只显示一次，设置完成后即失效。</p>
        </div>
        {#if note}<Notice>{note}</Notice>{/if}
        <Field label="ADMIN_AUTH_TOKEN" hint="找不到了？在服务器上运行 tgseek --reset-admin 生成新的令牌。">
          <input class="input mono" type="password" name="token" autocomplete="off" bind:value={token} disabled={locked} required />
        </Field>
      {:else}
        <div>
          <h1>登录管理后台</h1>
          <p class="lead">使用管理员用户名和密码登录。</p>
        </div>
        {#if note}<Notice>{note}</Notice>{/if}
        <Field label="用户名">
          <input class="input" type="text" name="username" autocomplete="username" bind:value={username} disabled={locked} required />
        </Field>
        <Field label="密码">
          <input class="input" type="password" name="password" autocomplete="current-password" bind:value={password} disabled={locked} required />
        </Field>
        {#if needsCode}
          <Field label="验证码" hint="验证器中的 6 位数字，或一个恢复码。">
            <input class="input mono" type="text" name="code" inputmode="text" autocomplete="one-time-code" bind:value={code} disabled={locked} required />
          </Field>
        {/if}
      {/if}
      {#if error}
        <p class="form-error" role="alert">{error}{#if locked}<span class="tnum">{remaining} 秒后可以重试</span>{/if}</p>
      {/if}
      <button class="btn primary" type="submit" disabled={busy || locked || !ready}>{busy ? "正在验证…" : setupRequired ? "继续" : "登录"}</button>
    </form>
    <p class="login-foot">{setupRequired ? "设置管理员账户之前，后台的其他功能都不可用。" : "登录状态保留 12 小时。"}</p>
  </div>
</main>
