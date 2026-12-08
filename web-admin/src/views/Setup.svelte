<script lang="ts">
  import Checkbox from "../components/Checkbox.svelte";
  import Field from "../components/Field.svelte";
  import Mark from "../components/Mark.svelte";
  import Notice from "../components/Notice.svelte";
  import { api, errorText } from "../lib/api";
  import type { AuthState } from "../lib/types";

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
  <div class="login-inner wide">
    {#if finished}
      <div class="login-card">
        <div class="brand"><Mark size={26} /><span class="brand-name">tgseek</span></div>
        <div>
          <h1>保存恢复码</h1>
          <p class="lead">验证器不可用时，每个恢复码可以代替验证码登录一次。它们只显示这一次。</p>
        </div>
        <ul class="recovery-codes mono">
          {#each finished.recoveryCodes ?? [] as item (item)}<li>{item}</li>{/each}
        </ul>
        <Checkbox bind:checked={saved} label="我已把恢复码保存到安全的地方" />
        <button class="btn primary" type="button" disabled={!saved} onclick={() => finished && ondone(finished)}>进入管理后台</button>
      </div>
    {:else}
      <form class="login-card" onsubmit={submit}>
        <div class="brand"><Mark size={26} /><span class="brand-name">tgseek</span></div>
        <div>
          <h1>创建管理员账户</h1>
          <p class="lead">设置用户名和密码后，一次性的 <code>ADMIN_AUTH_TOKEN</code> 立即失效，之后用这里的账户登录。</p>
        </div>
        <Field label="用户名" hint="字母、数字和 . _ @ -，最长 64 个字符。">
          <input class="input" type="text" name="username" autocomplete="username" maxlength="64" bind:value={username} required />
        </Field>
        <Field label="密码" hint={"至少 " + MIN_PASSWORD_LENGTH + " 个字符。"}>
          <input class="input" type="password" name="new-password" autocomplete="new-password" bind:value={password} required />
        </Field>
        <Field label="再次输入密码">
          <input class="input" type="password" name="confirm-password" autocomplete="new-password" bind:value={confirm} required />
        </Field>
        {#if mismatch}<p class="form-error" role="alert">两次输入的密码不一致。</p>{/if}

        {#if totp}
          <Notice>在验证器应用（如 Aegis、1Password、Google Authenticator）中手动添加下面的密钥，然后输入它显示的 6 位数字。</Notice>
          <Field label="验证器密钥">
            <input class="input mono" type="text" readonly value={totp.secret} />
          </Field>
          <Field label="otpauth 链接" hint="支持导入链接的验证器可以直接粘贴。">
            <input class="input mono" type="text" readonly value={totp.otpauthUri} />
          </Field>
          <Field label="验证码">
            <input class="input mono" type="text" name="totp" inputmode="numeric" autocomplete="one-time-code" maxlength="7" bind:value={totpCode} required />
          </Field>
          <button class="btn ghost" type="button" onclick={skipTotp}>暂不启用两步验证</button>
        {:else}
          <button class="btn" type="button" disabled={busy} onclick={startTotp}>启用两步验证（可选）</button>
        {/if}

        {#if error}<p class="form-error" role="alert">{error}</p>{/if}
        <button class="btn primary" type="submit" disabled={busy || !ready}>{busy ? "正在保存…" : "完成设置"}</button>
        <button class="btn ghost" type="button" onclick={oncancel}>退出</button>
      </form>
    {/if}
    <p class="login-foot">密码以 Argon2id 哈希保存；两步验证密钥加密后保存。</p>
  </div>
</main>
