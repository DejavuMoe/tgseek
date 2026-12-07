<script lang="ts">
  import Field from "../components/Field.svelte";
  import Mark from "../components/Mark.svelte";
  import Notice from "../components/Notice.svelte";
  import { api, ApiError, errorText } from "../lib/api";

  let { onlogin, note = "" }: { onlogin: (csrf: string) => void; note?: string } = $props();

  let credential = $state("");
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

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!credential || busy || locked) return;
    busy = true;
    error = "";
    try {
      const data = await api<{ csrfToken: string }>("auth/login", "POST", { credential });
      credential = "";
      onlogin(data.csrfToken);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const retry = Number(err.data.retryAfterSec) || 60;
        lockedUntil = Date.now() + retry * 1000;
        now = Date.now();
        error = "尝试次数过多，已暂时锁定。";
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
      <div>
        <h1>登录管理后台</h1>
        <p class="lead">输入 <code>ADMIN_AUTH_TOKEN</code> 或管理员密码。</p>
      </div>
      {#if note}<Notice>{note}</Notice>{/if}
      <Field label="登录凭据">
        <input class="input" type="password" name="credential" autocomplete="current-password" bind:value={credential} disabled={locked} required />
      </Field>
      {#if error}
        <p class="form-error" role="alert">{error}{#if locked}<span class="tnum">{remaining} 秒后可以重试</span>{/if}</p>
      {/if}
      <button class="btn primary" type="submit" disabled={busy || locked || !credential}>{busy ? "正在验证…" : "登录"}</button>
    </form>
    <p class="login-foot">登录状态保留 12 小时，仅供主人使用。</p>
  </div>
</main>
